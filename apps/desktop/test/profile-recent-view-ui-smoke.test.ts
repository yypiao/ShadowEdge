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

describe.skipIf(!UI_SMOKE)('Electron 最近打开视图', () => {
  it('空记录、最近排序、筛选、保存视图和刷新恢复可用且不改写手动顺序', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-recent-view-ui-'));
    const dbPath = join(dir, 'electron-data', 'shadowedge.db');
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-profile-recent-view');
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
      await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: true });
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

      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('recent-view');
      await page.getByLabel('创建数量').fill('3');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('recent-view-01', { exact: true }).waitFor();
      await page.getByText('recent-view-03', { exact: true }).waitFor();

      const initialDb = new DatabaseSync(dbPath, { readOnly: true });
      const initialOrder = initialDb.prepare(`
        SELECT name, display_order FROM profiles ORDER BY display_order ASC, name ASC
      `).all();
      initialDb.close();

      const presets = page.locator('.profile-view-presets');
      const recentButton = presets.getByRole('button', { name: /最近打开/ });
      await recentButton.click();
      expect(await recentButton.getAttribute('aria-pressed')).toBe('true');
      await page.getByRole('heading', { name: '还没有打开记录', exact: true }).waitFor();
      await page.getByRole('heading', { name: '还没有打开记录', exact: true }).scrollIntoViewIfNeeded();
      await capture('01-recent-empty');
      await page.getByRole('button', { name: '清除全部筛选', exact: true }).click();
      await expect.poll(() => page.locator('.profile-card').count()).toBe(3);

      const fixtureDb = new DatabaseSync(dbPath);
      const updateLastUsed = fixtureDb.prepare('UPDATE profiles SET last_used_at = ? WHERE name = ?');
      updateLastUsed.run('2026-12-04T08:00:00.000Z', 'recent-view-01');
      updateLastUsed.run('2026-12-05T08:00:00.000Z', 'recent-view-02');
      fixtureDb.close();

      await page.reload();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await expect.poll(() => page.locator('.profile-card').count()).toBe(3);
      await expect.poll(() => presets.locator('.recent-preset span').textContent()).toBe('2');
      await recentButton.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => page.locator('.profile-card').count()).toBe(2);
      await expect.poll(() => page.locator('.profile-card .profile-name').allTextContents())
        .toEqual(['recent-view-02', 'recent-view-01']);
      expect(await page.getByLabel('环境排序', { exact: true }).inputValue()).toBe('recent');
      await page.locator('.profile-card').first().scrollIntoViewIfNeeded();
      await capture('02-recent-cards');

      await page.getByLabel('搜索环境').fill('recent-view-01');
      await expect.poll(() => page.locator('.profile-card').count()).toBe(1);
      await page.getByLabel('搜索环境').fill('no-such-environment');
      await page.getByRole('heading', { name: '未找到匹配的环境', exact: true }).waitFor();
      await page.getByRole('heading', { name: '未找到匹配的环境', exact: true }).scrollIntoViewIfNeeded();
      await capture('03-search-empty');
      await page.getByLabel('搜索环境').fill('');
      await expect.poll(() => page.locator('.profile-card').count()).toBe(2);
      await page.locator('.profile-card').first().scrollIntoViewIfNeeded();

      await page.getByRole('button', { name: '保存视图', exact: true }).click();
      const nameDialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await nameDialog.getByLabel('视图名称').fill('最近打开记录');
      await nameDialog.getByLabel('视图名称').press('Enter');
      await nameDialog.waitFor({ state: 'hidden' });
      await expect.poll(() => page.getByRole('button', { name: '保存视图', exact: true }).isDisabled()).toBe(true);
      await capture('04-saved-view');

      await presets.getByRole('button', { name: '全部', exact: true }).click();
      await expect.poll(() => page.locator('.profile-card').count()).toBe(3);
      await page.reload();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await expect.poll(() => page.locator('.profile-card').count()).toBe(3);
      await page.locator('.saved-view-apply').filter({ hasText: '最近打开记录' }).click();
      await expect.poll(() => page.locator('.profile-card').count()).toBe(2);
      await expect.poll(() => page.locator('.profile-card .profile-name').allTextContents())
        .toEqual(['recent-view-02', 'recent-view-01']);
      expect(await presets.getByRole('button', { name: /最近打开/ })
        .getAttribute('aria-pressed')).toBe('true');

      await page.getByRole('button', { name: '列表', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(2);
      await page.locator('.profile-table-scroll').scrollIntoViewIfNeeded();
      const widths = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth + 1);
      await capture('05-recent-table');

      await electronApp.close();
      electronApp = undefined;
      const finalDb = new DatabaseSync(dbPath, { readOnly: true });
      const finalOrder = finalDb.prepare(`
        SELECT name, display_order FROM profiles ORDER BY display_order ASC, name ASC
      `).all();
      finalDb.close();
      expect(finalOrder).toEqual(initialOrder);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
