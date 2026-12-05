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

describe.skipIf(!UI_SMOKE)('Electron 批量代理编辑 UI', () => {
  it('批量设置主备与前置，展示逐项冲突并支持清除线路', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-batch-proxy-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-profile-batch-proxy');
    mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;

    const optionValue = async (label: string, host: string): Promise<string> => {
      const select = page.getByLabel(label, { exact: true });
      await select.waitFor();
      const value = await select.locator('option').evaluateAll((options, text) =>
        options.find((option) => option.textContent?.includes(text))?.value ?? null, host);
      if (!value) throw new Error(`未找到包含 ${host} 的代理选项：${label}`);
      return value;
    };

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

    const openFirstEditor = async () => {
      const card = page.locator('article.profile-card').filter({ hasText: 'batch-proxy-01' });
      await card.getByRole('button', { name: '编辑', exact: true }).click();
      return page.getByRole('dialog', { name: '编辑环境' });
    };

    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KEK: '55'.repeat(32) },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
      });

      await page.getByRole('button', { name: '代理', exact: true }).click();
      await page.getByLabel('批量导入代理').fill([
        'http://127.0.0.1:18081',
        'http://127.0.0.1:18082',
        'http://127.0.0.1:18083',
        'http://127.0.0.1:18084',
      ].join('\n'));
      await page.getByRole('button', { name: '导入代理', exact: true }).click();
      await page.getByText('已导入 4 个代理', { exact: false }).waitFor();

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('batch-proxy');
      await page.getByLabel('创建数量').fill('2');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('batch-proxy-01', { exact: true }).waitFor();
      await page.getByText('batch-proxy-02', { exact: true }).waitFor();
      const fixtureDb = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'));
      const updateResult = fixtureDb.prepare("UPDATE profiles SET status = 'running' WHERE name = 'batch-proxy-01'").run();
      expect(Number(updateResult.changes)).toBe(1);
      fixtureDb.close();
      await page.reload();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await page.locator('article.profile-card').filter({ hasText: 'batch-proxy-01' })
        .locator('.status-badge[data-status="running"]').waitFor();

      const primaryId = await (async () => {
        await page.getByLabel('全选环境').check();
        await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '批量编辑环境' });
        const apply = dialog.getByRole('button', { name: '应用到 2 个环境', exact: true });
        expect(await apply.isDisabled()).toBe(true);
        await dialog.getByLabel('批量修改故障切换', { exact: true }).selectOption('disabled');
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
        await dialog.waitFor();
        await dialog.getByText('其中 1 个环境正在运行或启动中', { exact: false }).waitFor();
        const value = await optionValue('批量修改主代理', '18081');
        await dialog.getByLabel('批量修改主代理', { exact: true }).selectOption(value);
        const upstream = await optionValue('批量修改主代理前置', '18082');
        await dialog.getByLabel('批量修改主代理前置', { exact: true }).selectOption(upstream);
        const backup = await optionValue('批量修改备用代理', '18083');
        await dialog.getByLabel('批量修改备用代理', { exact: true }).selectOption(backup);
        const backupUpstream = await optionValue('批量修改备用代理前置', '18084');
        await dialog.getByLabel('批量修改备用代理前置', { exact: true }).selectOption(backupUpstream);
        await dialog.getByLabel('批量修改故障切换', { exact: true }).selectOption('disabled');
        expect(await apply.isEnabled()).toBe(true);
        await dialog.evaluate((form) => { form.scrollTop = form.scrollHeight; });
        await capture('01-batch-proxy-settings');
        const widths = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth + 1);
        await apply.click();
        await page.locator('.batch-feedback')
          .getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
        await page.locator('.batch-feedback')
          .getByText('成功保存的线路配置将在对应环境下次启动后生效；运行中的环境未被自动停止或重启。', { exact: true }).waitFor();
        return { value, upstream, backup, backupUpstream };
      })();

      let editor = await openFirstEditor();
      await expect.poll(() => editor.getByLabel('编辑环境代理', { exact: true }).inputValue())
        .toBe(primaryId.value);
      expect(await editor.getByLabel('编辑主代理前置', { exact: true }).inputValue()).toBe(primaryId.upstream);
      expect(await editor.getByLabel('编辑备用代理', { exact: true }).inputValue()).toBe(primaryId.backup);
      expect(await editor.getByLabel('编辑备用代理前置', { exact: true }).inputValue()).toBe(primaryId.backupUpstream);
      expect(await editor.getByRole('checkbox', { name: /主代理无法连接时自动切换/ }).isChecked()).toBe(false);
      await editor.getByRole('button', { name: '取消', exact: true }).click();

      await page.getByLabel('全选环境').check();
      await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
      let dialog = page.getByRole('dialog', { name: '批量编辑环境' });
      await dialog.getByLabel('批量修改主代理', { exact: true }).selectOption(primaryId.backup);
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      const failure = page.locator('.batch-feedback');
      await failure.getByText('批量编辑：成功 0 个，失败 2 个', { exact: true }).waitFor();
      expect(await failure.getByText('主代理与备用代理不能相同', { exact: true }).count()).toBe(2);
      await failure.getByRole('button', { name: '关闭批量操作结果', exact: true }).click();

      editor = await openFirstEditor();
      expect(await editor.getByLabel('编辑环境代理', { exact: true }).inputValue()).toBe(primaryId.value);
      expect(await editor.getByLabel('编辑备用代理', { exact: true }).inputValue()).toBe(primaryId.backup);
      await editor.getByRole('button', { name: '取消', exact: true }).click();

      await page.getByLabel('全选环境').check();
      await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
      dialog = page.getByRole('dialog', { name: '批量编辑环境' });
      await dialog.getByLabel('批量修改主代理', { exact: true }).selectOption('builtin:direct');
      await dialog.getByLabel('批量修改备用代理', { exact: true }).selectOption('');
      await dialog.getByLabel('批量修改故障切换', { exact: true }).selectOption('enabled');
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await page.locator('.batch-feedback')
        .getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await capture('02-batch-proxy-cleared');

      editor = await openFirstEditor();
      expect(await editor.getByLabel('编辑环境代理', { exact: true }).inputValue()).toBe('builtin:direct');
      expect(await editor.getByLabel('编辑备用代理', { exact: true }).inputValue()).toBe('');
      expect(await editor.getByLabel('编辑主代理前置', { exact: false }).count()).toBe(0);
      expect(await editor.getByLabel('编辑备用代理前置', { exact: false }).count()).toBe(0);
      await editor.getByRole('button', { name: '取消', exact: true }).click();

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare(`
        SELECT proxy_id, proxy_upstream_id, backup_proxy_id, backup_proxy_upstream_id
        FROM profiles ORDER BY name
      `).all() as Array<{
        proxy_id: string | null;
        proxy_upstream_id: string | null;
        backup_proxy_id: string | null;
        backup_proxy_upstream_id: string | null;
      }>;
      db.close();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.proxy_id).toBeNull();
        expect(row.proxy_upstream_id).toBeNull();
        expect(row.backup_proxy_id).toBeNull();
        expect(row.backup_proxy_upstream_id).toBeNull();
      }
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
