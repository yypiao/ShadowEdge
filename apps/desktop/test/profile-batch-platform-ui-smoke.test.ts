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

describe.skipIf(!UI_SMOKE)('Electron 批量平台站点 UI', () => {
  it('自定义平台、绑定站点、解绑和清除均可操作，保留启动页并防止重复提交', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-batch-platform-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-profile-batch-platform');
    mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;

    const capture = async (name: string) => {
      await page.screenshot({ path: join(artifactDir, `${name}.png`) });
    };

    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KEK: '66'.repeat(32) },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
      });

      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('platform-batch');
      await page.getByLabel('创建数量').fill('2');
      await page.getByLabel('启动页面', { exact: true }).fill('https://initial.example.com/home');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('platform-batch-01', { exact: true }).waitFor();
      await page.getByText('platform-batch-02', { exact: true }).waitFor();

      const openBatch = async () => {
        await page.getByLabel('全选环境').check();
        await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '批量编辑环境' });
        await dialog.waitFor();
        return dialog;
      };

      const closeFeedback = async () => {
        const close = page.getByRole('button', { name: '关闭批量操作结果', exact: true });
        if (await close.isVisible()) await close.click();
      };

      const rowFor = (name: string) => page.locator('tr[data-profile-id]').filter({ hasText: name });

      let dialog = await openBatch();
      expect(await dialog.getByLabel('批量修改分组', { exact: true })
        .evaluate((input) => input === document.activeElement)).toBe(true);
      await dialog.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      dialog = await openBatch();
      const platformSelect = dialog.getByLabel('批量修改平台站点', { exact: true });
      const applyButton = dialog.getByRole('button', { name: '应用到 2 个环境', exact: true });
      await platformSelect.selectOption('custom-tag');
      expect(await applyButton.isDisabled()).toBe(true);
      await dialog.getByRole('alert').filter({ hasText: '请输入 1–64 个字符的平台标识' }).waitFor();
      await dialog.getByLabel('批量自定义平台标识').fill('facebook');
      expect(await applyButton.isEnabled()).toBe(true);
      await dialog.getByLabel('批量自定义平台标识').press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      const feedback = page.locator('.batch-feedback');
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await feedback.getByText('成功保存的平台/站点策略配置将在对应环境下次启动后生效。', { exact: true }).waitFor();
      await closeFeedback();

      await page.getByRole('button', { name: '列表', exact: true }).click();
      for (const name of ['platform-batch-01', 'platform-batch-02']) {
        const row = rowFor(name);
        await row.getByText('facebook', { exact: true }).waitFor();
        expect(await row.getByLabel(`切换站点 ${name}`).count()).toBe(0);
      }

      const firstRow = rowFor('platform-batch-01');
      await firstRow.locator('.profile-table-identity').click();
      let editor = page.getByRole('dialog', { name: '编辑环境' });
      await editor.waitFor();
      await editor.getByLabel('编辑平台标识', { exact: true }).fill('');
      await editor.getByRole('button', { name: '保存修改', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
      await firstRow.getByText('通用环境', { exact: true }).waitFor();

      dialog = await openBatch();
      await dialog.getByLabel('批量修改平台站点', { exact: true }).selectOption('site:amazon-de');
      await dialog.getByText('将绑定德国站并使用当前平台策略', { exact: false }).waitFor();
      await dialog.locator('.batch-edit-section').filter({ hasText: '平台与站点策略' })
        .getByLabel('批量修改平台站点').scrollIntoViewIfNeeded();
      await capture('01-site-binding');
      const siteApply = dialog.getByRole('button', { name: '应用到 2 个环境', exact: true });
      // 同一事件循环内触发两次提交，验证 ref 锁而不是仅依赖渲染后的 disabled。
      await siteApply.evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
      await dialog.waitFor({ state: 'hidden' });
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await closeFeedback();

      for (const name of ['platform-batch-01', 'platform-batch-02']) {
        await expect.poll(() => page.getByLabel(`切换站点 ${name}`).inputValue()).toBe('amazon-de');
      }
      const row = rowFor('platform-batch-01');
      await row.locator('.profile-table-identity').click();
      editor = page.getByRole('dialog', { name: '编辑环境' });
      await editor.waitFor();
      expect(await editor.getByLabel('编辑启动页面').inputValue()).toBe('https://initial.example.com/home');
      await editor.getByRole('button', { name: '取消', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });

      dialog = await openBatch();
      await dialog.getByLabel('批量修改平台站点', { exact: true }).selectOption('detach-site');
      await dialog.getByText('保留各环境已有平台标签，清除站点绑定和固定策略版本', { exact: false }).waitFor();
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await closeFeedback();
      for (const name of ['platform-batch-01', 'platform-batch-02']) {
        await expect.poll(() => page.getByLabel(`切换站点 ${name}`).inputValue()).toBe('');
        expect(await rowFor(name).getByText('amazon', { exact: true }).count()).toBeGreaterThan(0);
      }

      dialog = await openBatch();
      await dialog.getByLabel('批量修改平台站点', { exact: true }).selectOption('clear-platform');
      await dialog.getByText('清除平台标签、站点绑定和固定策略版本', { exact: false }).waitFor();
      await dialog.locator('.batch-edit-section').filter({ hasText: '平台与站点策略' })
        .getByLabel('批量修改平台站点').scrollIntoViewIfNeeded();
      await capture('02-clear-platform');
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await closeFeedback();

      for (const name of ['platform-batch-01', 'platform-batch-02']) {
        const clearedRow = rowFor(name);
        await clearedRow.getByText('通用环境', { exact: true }).waitFor();
        expect(await clearedRow.getByLabel(`切换站点 ${name}`).count()).toBe(0);
      }
      await page.locator('.toast-stack').waitFor({ state: 'hidden', timeout: 8000 });
      await capture('03-platform-cleared-table');

      const widths = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth + 1);

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare(
        'SELECT platform_tag, platform_site_id, platform_policy_version, startup_urls FROM profiles ORDER BY name',
      ).all() as Array<{
        platform_tag: string | null;
        platform_site_id: string | null;
        platform_policy_version: string | null;
        startup_urls: string;
      }>;
      const siteAudit = db.prepare(
        "SELECT COUNT(*) AS count FROM audit_local WHERE action = 'profile:update' AND detail LIKE '%amazon-de%'",
      ).get() as { count: number };
      db.close();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.platform_tag).toBeNull();
        expect(row.platform_site_id).toBeNull();
        expect(row.platform_policy_version).toBeNull();
        expect(JSON.parse(row.startup_urls)).toEqual(['https://initial.example.com/home']);
      }
      expect(siteAudit.count).toBe(2);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
