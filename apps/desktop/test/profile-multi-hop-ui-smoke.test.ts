import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!UI_SMOKE)('Electron 直接 IP 与多级代理链 UI', () => {
  it('快捷保存 IP、排序/移除多跳、创建回显并清空链', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-multi-hop-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-profile-multi-hop');
    mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;

    const dismissToasts = async () => {
      await page.locator('.toast').evaluateAll((toasts) => {
        toasts.forEach((toast) => {
          if (toast instanceof HTMLButtonElement) toast.click();
        });
      });
    };

    const capture = async (name: string) => {
      await dismissToasts();
      await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: false });
    };

    const optionValue = async (label: string, marker: string): Promise<string> => {
      const select = page.getByLabel(label, { exact: true });
      await select.waitFor();
      const value = await select.locator('option').evaluateAll((options, text) =>
        options.find((option) => option.textContent?.includes(text))?.value ?? null, marker);
      if (!value) throw new Error(`未找到包含 ${marker} 的代理选项：${label}`);
      return value;
    };

    const chainValues = async (chainLabel: string): Promise<string[]> => {
      const chain = page.locator('.proxy-chain-editor').filter({
        has: page.getByLabel(chainLabel, { exact: false }),
      });
      return chain.locator('.proxy-chain-hop select').evaluateAll((selects) =>
        selects.flatMap((select) => select instanceof HTMLSelectElement ? [select.value] : []));
    };

    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KEK: '55'.repeat(32),
          SHADOWEDGE_LOCAL_UPSTREAM: 'http://127.0.0.1:1',
        },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
      });

      await page.getByRole('button', { name: '代理', exact: true }).click();
      await page.getByLabel('批量导入代理').fill([
        'http://127.0.0.1:19082',
        'http://127.0.0.1:19083',
        'socks5://127.0.0.1:19084',
        'http://127.0.0.1:19085',
        'socks5://127.0.0.1:19086',
      ].join('\n'));
      await page.getByRole('button', { name: '导入代理', exact: true }).click();
      await page.getByText('已导入 5 个代理', { exact: false }).waitFor();
      await capture('01-proxy-library');

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      const dialog = page.getByRole('dialog', { name: '新建环境' });
      const primary = dialog.getByLabel('主代理', { exact: true });
      const primaryField = primary.locator('..');
      const quickToggle = primaryField.getByRole('button', { name: '＋ 直接填写代理 IP / 端口' });

      await quickToggle.click();
      let quickForm = primaryField.locator('.proxy-quick-form');
      await quickForm.getByLabel('主代理快捷主机').waitFor();
      expect(await quickForm.getByLabel('主代理快捷主机').evaluate((input) =>
        input === document.activeElement)).toBe(true);
      await quickForm.getByLabel('主代理快捷主机').fill('bad host');
      await quickForm.getByLabel('主代理快捷端口').fill('70000');
      await quickForm.getByRole('button', { name: '保存为代理并使用', exact: true }).click();
      await quickForm.getByRole('alert').filter({ hasText: '有效的代理 IP' }).waitFor();
      await capture('02-quick-proxy-validation');

      await quickForm.getByRole('button', { name: '取消', exact: true }).click();
      await quickForm.waitFor({ state: 'hidden' });
      expect(await quickToggle.evaluate((button) => button === document.activeElement)).toBe(true);
      await quickToggle.click();
      quickForm = primaryField.locator('.proxy-quick-form');
      expect(await quickForm.getByLabel('主代理快捷主机').inputValue()).toBe('');

      await quickForm.getByLabel('主代理快捷协议').selectOption('http');
      await quickForm.getByLabel('主代理快捷主机').fill('127.0.0.1');
      await quickForm.getByLabel('主代理快捷端口').fill('19081');
      await quickForm.getByLabel('主代理快捷名称').fill('x'.repeat(121));
      await quickForm.getByLabel('主代理快捷用户名').fill('quick-user');
      await quickForm.getByLabel('主代理快捷密码').fill('quick-pass');
      await quickForm.getByRole('button', { name: '保存为代理并使用', exact: true }).click();
      await quickForm.getByRole('alert').filter({ hasText: '代理名称、协议、主机或端口无效' }).waitFor();
      await capture('03-quick-proxy-save-failed');

      await quickForm.getByLabel('主代理快捷名称').fill('quick-exit');
      await quickForm.getByLabel('主代理快捷名称').press('Enter');
      await quickForm.waitFor({ state: 'hidden' });
      expect(await primary.locator('option:checked').textContent()).toMatch(/quick-exit/);
      const exitValue = await primary.inputValue();

      const addPrimary = dialog.getByLabel('添加主代理前置', { exact: true });
      const entryValue = await optionValue('添加主代理前置', '19082');
      await addPrimary.selectOption(entryValue);
      const middleValue = await optionValue('添加主代理前置', '19083');
      await addPrimary.selectOption(middleValue);
      const extraValue = await optionValue('添加主代理前置', '19084');
      await addPrimary.selectOption(extraValue);

      const primaryChain = dialog.locator('.proxy-chain-editor').first();
      expect(await primaryChain.locator('.proxy-chain-hop').count()).toBe(3);
      expect(await primaryChain.getByRole('button', { name: '上移主代理前置 1' }).isDisabled()).toBe(true);
      expect(await primaryChain.getByRole('button', { name: '下移主代理前置 3' }).isDisabled()).toBe(true);
      const addOptions = await addPrimary.locator('option').evaluateAll((options) =>
        options.map((option) => option.value));
      expect(addOptions).not.toContain(entryValue);
      expect(addOptions).not.toContain(exitValue);

      await primaryChain.getByRole('button', { name: '上移主代理前置 2' }).click();
      expect(await chainValues('主代理前置')).toEqual([middleValue, entryValue, extraValue]);
      await primaryChain.getByRole('button', { name: '下移主代理前置 1' }).click();
      expect(await chainValues('主代理前置')).toEqual([entryValue, middleValue, extraValue]);
      await primaryChain.getByRole('button', { name: '移除主代理前置 3' }).click();
      expect(await primaryChain.locator('.proxy-chain-hop').count()).toBe(2);
      expect(await chainValues('主代理前置')).toEqual([entryValue, middleValue]);

      const backup = dialog.getByLabel('备用代理', { exact: true });
      const backupExitValue = await optionValue('备用代理', '19086');
      await backup.selectOption(backupExitValue);
      const addBackup = dialog.getByLabel('添加备用代理前置', { exact: true });
      const backupEntryValue = await optionValue('添加备用代理前置', '19085');
      await addBackup.selectOption(backupEntryValue);
      expect(await chainValues('备用代理前置')).toEqual([backupEntryValue]);

      await dialog.getByPlaceholder('例如：美区亚马逊-01').fill('multi-hop-ui');
      await primary.scrollIntoViewIfNeeded();
      await capture('04-create-ordered-chains');
      const widths = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth + 1);

      await dialog.getByRole('button', { name: '创建环境', exact: true }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 60000 });
      const card = page.locator('article.profile-card').filter({ hasText: 'multi-hop-ui' });
      await card.waitFor();
      await card.locator('section[aria-label="主线路"] summary').click();
      const primaryLine = card.locator('section[aria-label="主线路"]');
      await primaryLine.getByText('前置 1', { exact: true }).waitFor();
      expect(await primaryLine.locator('.proxy-hops').textContent()).toContain('imported-1');
      expect(await primaryLine.locator('.proxy-hops').textContent()).toContain('imported-2');
      await card.scrollIntoViewIfNeeded();
      await capture('05-created-profile');

      await card.getByRole('button', { name: '编辑', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '编辑环境' });
      expect(await editor.getByLabel('编辑环境代理', { exact: true }).inputValue()).toBe(exitValue);
      expect(await chainValues('编辑主代理前置')).toEqual([entryValue, middleValue]);
      expect(await editor.getByLabel('编辑备用代理', { exact: true }).inputValue()).toBe(backupExitValue);
      expect(await chainValues('编辑备用代理前置')).toEqual([backupEntryValue]);
      await editor.getByLabel('编辑主代理前置 1', { exact: true }).scrollIntoViewIfNeeded();
      await capture('06-edit-chain-echo');

      await editor.getByRole('button', { name: '全量检测编辑环境代理', exact: true }).click();
      await editor.locator('.proxy-check-message.danger')
        .filter({ hasText: '连接不可用' }).waitFor({ timeout: 60000 });
      await capture('07-full-chain-unavailable');
      await editor.getByRole('button', { name: '全量检测编辑环境代理', exact: true }).click();
      await editor.locator('.proxy-check-message.danger')
        .filter({ hasText: '连接不可用' }).waitFor({ timeout: 60000 });

      await editor.getByRole('button', { name: '移除编辑主代理前置 2', exact: true }).click();
      await editor.getByRole('button', { name: '移除编辑主代理前置', exact: true }).click();
      expect(await editor.locator('.proxy-chain-editor').first().locator('.proxy-chain-hop').count()).toBe(0);
      await editor.getByRole('button', { name: '保存修改', exact: true }).click();
      await editor.waitFor({ state: 'hidden', timeout: 60000 });

      await card.getByRole('button', { name: '编辑', exact: true }).click();
      const reopened = page.getByRole('dialog', { name: '编辑环境' });
      expect(await reopened.locator('.proxy-chain-editor').first().locator('.proxy-chain-hop').count()).toBe(0);
      expect(await reopened.getByLabel('编辑环境代理', { exact: true }).inputValue()).toBe(exitValue);
      await reopened.getByRole('button', { name: '取消', exact: true }).click();
      await reopened.waitFor({ state: 'hidden' });

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const profiles = db.prepare(`
        SELECT proxy_id, proxy_upstream_id, proxy_upstream_ids,
               backup_proxy_id, backup_proxy_upstream_id, backup_proxy_upstream_ids
        FROM profiles WHERE name = 'multi-hop-ui'
      `).all() as Array<{
        proxy_id: string | null;
        proxy_upstream_id: string | null;
        proxy_upstream_ids: string;
        backup_proxy_id: string | null;
        backup_proxy_upstream_id: string | null;
        backup_proxy_upstream_ids: string;
      }>;
      const quickProxy = db.prepare(`
        SELECT label, username, secret_ciphertext FROM proxies WHERE label = 'quick-exit'
      `).get() as { label: string; username: string; secret_ciphertext: string | null } | undefined;
      db.close();

      expect(profiles).toHaveLength(1);
      expect(profiles[0]).toMatchObject({
        proxy_id: exitValue,
        proxy_upstream_id: null,
        proxy_upstream_ids: '[]',
        backup_proxy_id: backupExitValue,
        backup_proxy_upstream_id: backupEntryValue,
      });
      expect(JSON.parse(profiles[0]!.backup_proxy_upstream_ids)).toEqual([backupEntryValue]);
      expect(quickProxy?.username).toBe('quick-user');
      expect(quickProxy?.secret_ciphertext).toBeTruthy();
      expect(JSON.stringify(quickProxy)).not.toContain('quick-pass');
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300000);
});
