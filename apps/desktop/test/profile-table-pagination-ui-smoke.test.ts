import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!UI_SMOKE)('Electron 环境列配置与分页 UI', () => {
  it('列设置、常用视图、跨页选择和末页收敛在 1080px 下可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-scale-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-profile-scale');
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

    const capture = async (name: string, fullPage = true) => {
      await page.evaluate(() => window.scrollTo(0, 0));
      await dismissToasts();
      await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage });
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

      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('scale');
      await page.getByLabel('创建数量').fill('11');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).waitFor();
      await page.getByRole('button', { name: '列表', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(11);
      await page.getByText('第 1–11 项 · 共 11 项', { exact: true }).waitFor();

      await page.getByRole('button', { name: '列设置', exact: true }).click();
      let dialog = page.getByRole('dialog', { name: '列表列设置' });
      expect(await dialog.getByRole('checkbox', { name: '平台 / 分组' })
        .evaluate((input) => input === document.activeElement)).toBe(true);
      await capture('01-column-dialog', false);
      await dialog.getByRole('checkbox', { name: '平台 / 分组' }).uncheck();
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('.profile-data-table th[data-profile-column="platform"]').waitFor();

      await page.getByRole('button', { name: '列设置', exact: true }).click();
      dialog = page.getByRole('dialog', { name: '列表列设置' });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await page.getByRole('button', { name: '列设置', exact: true })
        .evaluate((button) => button === document.activeElement)).toBe(true);

      await page.getByRole('button', { name: '列设置', exact: true }).click();
      dialog = page.getByRole('dialog', { name: '列表列设置' });
      await dialog.getByRole('checkbox', { name: '线路' }).uncheck();
      await dialog.getByRole('checkbox', { name: '状态' }).uncheck();
      await dialog.getByRole('button', { name: '保存设置', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table th[data-profile-column="route"]').count()).toBe(0);
      expect(await page.locator('.profile-data-table th[data-profile-column="status"]').count()).toBe(0);
      await capture('01-columns-applied');

      const saveView = page.getByRole('button', { name: '保存视图', exact: true });
      expect(await saveView.isEnabled()).toBe(true);
      await saveView.click();
      const nameDialog = page.getByRole('dialog', { name: '保存常用筛选视图' });
      await nameDialog.getByLabel('视图名称').fill('精简列表');
      await nameDialog.getByLabel('视图名称').press('Enter');
      await nameDialog.waitFor({ state: 'hidden' });

      await page.getByRole('button', { name: '列设置', exact: true }).click();
      dialog = page.getByRole('dialog', { name: '列表列设置' });
      await dialog.getByRole('button', { name: '恢复默认', exact: true }).click();
      await dialog.getByRole('button', { name: '保存设置', exact: true }).click();
      await page.locator('.profile-data-table th[data-profile-column="route"]').waitFor();
      await page.getByRole('button', { name: '精简列表', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table th[data-profile-column="route"]').count()).toBe(0);
      await page.reload();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await page.locator('.profile-data-table tbody tr').first().waitFor();
      expect(await page.locator('.profile-data-table th[data-profile-column="route"]').count()).toBe(0);
      await page.getByRole('button', { name: '精简列表', exact: true }).waitFor();

      await page.getByLabel('每页显示数量').selectOption('10');
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(10);
      await page.getByText('第 1–10 项 · 共 11 项', { exact: true }).waitFor();
      await page.getByRole('button', { name: '第 2 页', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(1);
      await page.getByText('第 11–11 项 · 共 11 项', { exact: true }).waitFor();
      await capture('02-second-page');

      await page.getByLabel('搜索环境').fill('scale-01');
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(1);
      await page.getByText('第 1–1 项 · 共 1 项', { exact: true }).waitFor();
      await page.getByLabel('搜索环境').fill('');
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(10);
      await page.getByRole('button', { name: '第 2 页', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(1);
      await page.getByRole('button', { name: '卡片', exact: true }).click();
      await expect.poll(() => page.locator('.profile-card').count()).toBe(1);
      await page.locator('.profile-name').filter({ hasText: 'scale-11' }).waitFor();
      await page.getByRole('button', { name: '列表', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(1);

      await page.getByRole('button', { name: '第 1 页', exact: true }).click();
      await page.getByLabel('全选环境').check();
      await page.getByRole('button', { name: '批量编辑 (10)', exact: true }).waitFor();
      await page.getByRole('button', { name: '选择全部 11 个筛选结果', exact: true }).click();
      await page.getByText('已选 11 项', { exact: true }).waitFor();
      await page.getByRole('button', { name: '第 2 页', exact: true }).click();
      await expect.poll(() => page.getByLabel('选择环境 scale-11').isChecked()).toBe(true);
      await page.getByRole('button', { name: '批量编辑 (11)', exact: true }).click();
      const batchDialog = page.getByRole('dialog', { name: '批量编辑环境' });
      await batchDialog.getByText('已选择 11 个环境。', { exact: false }).waitFor();
      await batchDialog.getByRole('button', { name: '取消', exact: true }).click();
      await capture('03-cross-page-selection');
      await page.getByRole('button', { name: '清除选择', exact: true }).click();
      await page.getByText('已选 0 项', { exact: true }).waitFor();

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
      expect(pageWidths.scrollWidth).toBeLessThanOrEqual(pageWidths.clientWidth + 1);
      await capture('04-narrow-pagination');
      await page.locator('.profile-pagination-footer').scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifactDir, '04b-narrow-pagination-footer.png') });

      page.once('dialog', (confirmDialog) => { void confirmDialog.accept(); });
      await page.getByRole('button', { name: '移入回收站 scale-11', exact: true }).click();
      await expect.poll(() => page.locator('.profile-data-table tbody tr').count()).toBe(10);
      await page.getByText('第 1–10 项 · 共 10 项', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: '第 2 页', exact: true }).count()).toBe(0);
      await page.locator('.profile-table-scroll').evaluate((node) => { node.scrollLeft = 0; });
      await page.locator('.profile-pagination-footer').scrollIntoViewIfNeeded();
      await dismissToasts();
      await page.screenshot({ path: join(artifactDir, '05-last-page-removed.png') });

      await page.addInitScript(() => {
        window.localStorage.setItem('shadowedge:profile-table-columns', '{bad json');
        window.localStorage.setItem('shadowedge:profile-page-size', 'invalid');
      });
      await page.reload();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await page.locator('.profile-data-table tbody tr').first().waitFor();
      expect(await page.locator('.profile-data-table th[data-profile-column="route"]').count()).toBe(1);
      expect(await page.locator('.profile-data-table th[data-profile-column="status"]').count()).toBe(1);
      expect(await page.getByLabel('每页显示数量').inputValue()).toBe('25');

      await electronApp.close();
      electronApp = undefined;
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
