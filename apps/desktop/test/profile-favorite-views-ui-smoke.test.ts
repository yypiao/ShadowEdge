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

async function createProfile(
  page: Page,
  name: string,
  options: { group?: string; tags?: string } = {},
): Promise<void> {
  await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
  await page.getByPlaceholder('例如：美区亚马逊-01').fill(name);
  if (options.group) await page.getByLabel('环境分组', { exact: true }).selectOption({ label: options.group });
  if (options.tags) await page.getByLabel('环境标签', { exact: true }).fill(options.tags);
  await page.getByRole('button', { name: '创建环境', exact: true }).click();
  await page.locator('.profile-name').filter({ hasText: name }).waitFor();
}

async function profileNames(page: Page): Promise<string[]> {
  return page.locator('.profile-name').allTextContents();
}

describe.skipIf(!UI_SMOKE)('Electron 星标与常用筛选视图 UI', () => {
  it('星标和视图 CRUD 在卡片/列表、刷新及窄窗口下保持可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-favorite-views-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-favorite-views');
    mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    const capture = async (name: string) => {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.locator('.toast').evaluateAll((toasts) => {
        toasts.forEach((toast) => {
          if (toast instanceof HTMLButtonElement) toast.click();
        });
      });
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
      const favoritePreset = page.locator('.profile-view-presets')
        .getByRole('button', { name: /^星标/ });

      await page.getByLabel('新分组名称').fill('重点组');
      await page.getByRole('button', { name: '创建分组', exact: true }).click();
      await page.getByRole('option', { name: '重点组' }).waitFor({ state: 'attached' });
      await createProfile(page, 'favorite-alpha', { group: '重点组', tags: '重点,美区' });
      await createProfile(page, 'favorite-beta', { group: '重点组', tags: '重点' });
      await createProfile(page, 'other-gamma');
      await expect.poll(() => profileNames(page)).toEqual([
        'favorite-alpha', 'favorite-beta', 'other-gamma',
      ]);

      const saveButton = page.getByRole('button', { name: '保存视图', exact: true });
      expect(await saveButton.isDisabled()).toBe(true);
      await favoritePreset.click();
      await page.getByRole('heading', { name: '还没有星标环境' }).waitFor();
      await capture('01-empty-favorites');
      await page.getByRole('button', { name: '清除全部筛选' }).click();
      await expect.poll(() => profileNames(page)).toHaveLength(3);

      await page.getByRole('button', { name: '星标环境 favorite-alpha', exact: true }).click();
      await page.getByRole('button', { name: '取消星标 favorite-alpha', exact: true }).waitFor();
      await page.getByRole('button', { name: '星标环境 favorite-beta', exact: true }).click();
      await page.getByRole('button', { name: '取消星标 favorite-beta', exact: true }).waitFor();
      await capture('02-starred-cards');

      await favoritePreset.click();
      await expect.poll(() => profileNames(page)).toEqual(['favorite-alpha', 'favorite-beta']);
      await page.getByLabel('搜索环境').fill('alpha');
      await expect.poll(() => profileNames(page)).toEqual(['favorite-alpha']);
      await capture('03-filtered-before-save');

      await saveButton.click();
      let dialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      expect(await dialog.getByLabel('视图名称')
        .evaluate((input) => input === document.activeElement)).toBe(true);
      await dialog.getByLabel('视图名称').fill('   ');
      await dialog.getByRole('button', { name: '保存视图', exact: true }).click();
      await dialog.getByRole('alert').filter({ hasText: '1–30' }).waitFor();
      await capture('05a-empty-name-error');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });

      await saveButton.click();
      dialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await dialog.getByLabel('视图名称').fill('临时取消');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await page.getByRole('button', { name: '临时取消', exact: true }).count()).toBe(0);

      await saveButton.click();
      dialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await dialog.getByLabel('视图名称').fill('Alpha 星标');
      await dialog.getByLabel('视图名称').press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Alpha 星标', exact: true }).waitFor();
      expect(await saveButton.isDisabled()).toBe(true);
      await capture('04-saved-view');

      await page.reload();
      await page.locator('.profile-name').first().waitFor();
      await page.getByRole('button', { name: 'Alpha 星标', exact: true }).click();
      expect(await page.getByLabel('搜索环境').inputValue()).toBe('alpha');
      expect(await favoritePreset.getAttribute('aria-pressed')).toBe('true');
      await expect.poll(() => profileNames(page)).toEqual(['favorite-alpha']);

      await page.getByRole('button', { name: '重命名视图 Alpha 星标', exact: true }).click();
      dialog = page.getByRole('dialog', { name: '重命名常用视图' });
      expect(await dialog.getByLabel('视图名称').inputValue()).toBe('Alpha 星标');
      await dialog.getByLabel('视图名称').fill('Alpha 常用');
      await dialog.getByRole('button', { name: '保存名称', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Alpha 常用', exact: true }).waitFor();

      await page.getByLabel('搜索环境').fill('beta');
      await saveButton.click();
      dialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await dialog.getByLabel('视图名称').fill('Alpha 常用');
      await dialog.getByRole('button', { name: '保存视图', exact: true }).click();
      await dialog.getByRole('alert').filter({ hasText: '已有同名视图' }).waitFor();
      await capture('05-duplicate-name-error');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();

      await page.getByRole('button', { name: 'Alpha 常用', exact: true }).click();
      page.once('dialog', (confirmDialog) => { void confirmDialog.dismiss(); });
      await page.getByRole('button', { name: '删除视图 Alpha 常用', exact: true }).click();
      await page.getByRole('button', { name: 'Alpha 常用', exact: true }).waitFor();
      page.once('dialog', (confirmDialog) => { void confirmDialog.accept(); });
      await page.getByRole('button', { name: '删除视图 Alpha 常用', exact: true }).click();
      await page.getByRole('button', { name: 'Alpha 常用', exact: true }).waitFor({ state: 'hidden' });
      await expect.poll(() => profileNames(page)).toEqual(['favorite-alpha']);

      await page.getByRole('button', { name: '全部', exact: true }).click();
      await expect.poll(() => profileNames(page)).toHaveLength(3);
      await page.getByLabel('按分组筛选').selectOption({ label: '重点组' });
      await page.getByLabel('环境排序').selectOption('name');
      await saveButton.click();
      dialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await dialog.getByLabel('视图名称').fill('重点组名称');
      await dialog.getByLabel('视图名称').press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      expect(await page.getByLabel('环境排序').inputValue()).toBe('name');

      await page.getByRole('button', { name: '全部', exact: true }).click();
      await page.getByRole('button', { name: '列表', exact: true }).click();
      await page.getByRole('row', { name: /favorite-alpha/ }).waitFor();
      await page.getByRole('button', { name: '取消星标 favorite-beta', exact: true }).click();
      await page.getByRole('button', { name: '星标环境 other-gamma', exact: true }).click();
      await page.getByRole('button', { name: '取消星标 other-gamma', exact: true }).waitFor();
      await capture('06-table-layout');

      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
      });
      await page.waitForTimeout(300);
      const pageWidths = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
      }));
      expect(pageWidths.innerWidth).toBeGreaterThanOrEqual(1079);
      expect(pageWidths.innerWidth).toBeLessThanOrEqual(1081);
      expect(pageWidths.scrollWidth).toBeLessThanOrEqual(pageWidths.clientWidth + 1);
      await capture('07-narrow-window');
      const tableScroll = page.locator('.profile-table-scroll');
      await tableScroll.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifactDir, '07b-narrow-table-start.png') });
      await tableScroll.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(artifactDir, '07c-narrow-table-actions.png') });

      await page.addInitScript(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (key === 'shadowedge:profile-saved-views') {
            throw new DOMException('blocked', 'QuotaExceededError');
          }
          return original.call(this, key, value);
        };
      });
      await page.reload();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await page.locator('.profile-table-name-cell').first().waitFor();
      await page.getByRole('button', { name: '重点组名称', exact: true }).waitFor();
      await page.getByLabel('搜索环境').fill('gamma');
      await saveButton.click();
      dialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await dialog.getByLabel('视图名称').fill('仅本次会话');
      await dialog.getByLabel('视图名称').press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      await page.getByText('本地存储不可用：常用视图仅保留在本次会话，刷新后会丢失。')
        .waitFor({ timeout: 5000 });
      await page.getByRole('button', { name: '仅本次会话', exact: true }).waitFor();
      await capture('08-storage-error');

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare('SELECT name, favorite, display_order FROM profiles ORDER BY display_order')
        .all() as Array<{ name: string; favorite: number; display_order: number }>;
      const migration = db.prepare('SELECT name FROM schema_migrations WHERE id = 28').get() as { name: string };
      db.close();
      expect(rows).toEqual([
        { name: 'favorite-alpha', favorite: 1, display_order: 1 },
        { name: 'favorite-beta', favorite: 0, display_order: 2 },
        { name: 'other-gamma', favorite: 1, display_order: 3 },
      ]);
      expect(migration).toEqual({ name: 'profile_favorite' });
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);
});
