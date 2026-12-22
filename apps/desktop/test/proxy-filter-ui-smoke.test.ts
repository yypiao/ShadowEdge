import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
  join(process.cwd(), '.context', 'ui-proxy-filters');

describe.skipIf(!UI_SMOKE)('Electron 代理线路 IP 搜索、快捷键与状态筛选', () => {
  let electronApp: ElectronApplication | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await electronApp?.close().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('快捷键聚焦、IP:端口与出口 IP 搜索、组合状态、空结果清除和 1080px 布局均可用', async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-filters-'));
    mkdirSync(artifactDir, { recursive: true });
    electronApp = await _electron.launch({
      executablePath: electronBinary,
      args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
      cwd: dir,
      env: { ...process.env, SHADOWEDGE_KEK: '68'.repeat(32) },
    });
    const page = await electronApp.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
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

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1440, 900);
    });
    await page.getByRole('heading', { name: '环境管理' }).waitFor();
    await page.getByRole('button', { name: '代理', exact: true }).click();

    const createProxy = async (label: string, host: string, port: number, protocol?: 'socks5') => {
      await page.getByRole('button', { name: '新建代理', exact: true }).click();
      const dialog = page.getByRole('dialog').filter({ hasText: '新建代理' });
      await dialog.getByLabel('代理名称', { exact: true }).fill(label);
      if (protocol) await dialog.getByLabel('代理协议', { exact: true }).selectOption(protocol);
      await dialog.getByLabel('代理主机', { exact: true }).fill(host);
      await dialog.getByLabel('代理端口', { exact: true }).fill(String(port));
      await dialog.getByRole('button', { name: '创建代理', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByText(label, { exact: true }).waitFor();
    };

    await createProxy('filter-us', '10.20.0.1', 8080);
    await createProxy('filter-jp', '10.20.0.2', 1080, 'socks5');
    await createProxy('filter-eu', '10.20.0.3', 3128);
    expect(await page.locator('.proxy-card').count()).toBe(3);

    const findShortcut = process.platform === 'darwin' ? 'Meta+F' : 'Control+F';
    await page.keyboard.press(findShortcut);
    const search = page.getByLabel('搜索代理', { exact: true });
    expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
    await search.fill('10.20.0.3:3128');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-eu' }).waitFor();
    await capture('00-search-ip-endpoint');
    await page.keyboard.press('Escape');
    expect(await search.inputValue()).toBe('');
    expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
    expect(await page.locator('.proxy-card').count()).toBe(3);

    await page.getByRole('button', { name: '环境管理', exact: true }).click();
    await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
    const createDialog = page.getByRole('dialog').filter({ hasText: '新建环境' });
    await createDialog.getByPlaceholder('例如：美区亚马逊-01').fill('binding-env');
    await createDialog.getByRole('button', { name: '创建环境', exact: true }).click();
    await createDialog.waitFor({ state: 'hidden' });
    const profileCard = page.locator('article.profile-card').filter({ hasText: 'binding-env' });
    await profileCard.waitFor();
    await profileCard.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '编辑环境' });
    const proxySelect = editor.getByLabel('编辑环境代理', { exact: true });
    const proxyOption = await proxySelect.locator('option').filter({ hasText: 'filter-us' })
      .first().getAttribute('value');
    if (!proxyOption) throw new Error('找不到 filter-us 的代理选项');
    await proxySelect.selectOption(proxyOption);
    await editor.getByRole('button', { name: '保存修改', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '代理', exact: true }).click();
    const usCard = page.locator('.proxy-card').filter({ hasText: 'filter-us' });
    await expect.poll(() => usCard.locator('.proxy-usage span').textContent())
      .toBe('用于 1 个环境：binding-env');

    await search.fill('binding-env');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-us' }).waitFor();
    await capture('00-binding-environment');
    await page.locator('.proxy-filter-bar').getByRole('button', { name: '清除筛选', exact: true }).click();
    expect(await search.inputValue()).toBe('');

    await search.fill('10.20.0.3');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-eu' }).waitFor();
    await page.locator('.proxy-filter-bar').getByRole('button', { name: '清除筛选', exact: true }).click();
    expect(await search.inputValue()).toBe('');
    expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
    expect(await page.locator('.proxy-card').count()).toBe(3);

    const ids = await page.locator('.proxy-card').evaluateAll((cards) => cards.map((card) => ({
      id: card.getAttribute('data-proxy-id') ?? '',
      label: card.querySelector('.proxy-name-row strong')?.textContent ?? '',
    })));
    await electronApp.evaluate(({ ipcMain }, entries: Array<{ id: string; label: string }>) => {
      const healthyId = entries.find((entry) => entry.label === 'filter-us')?.id;
      const unavailableId = entries.find((entry) => entry.label === 'filter-jp')?.id;
      ipcMain.removeHandler('proxy:check');
      ipcMain.handle('proxy:check', async (_event, proxyId: string) => ({
        proxyId,
        checkedAt: new Date().toISOString(),
        reachable: proxyId === healthyId,
        exitIp: proxyId === healthyId ? '203.0.113.55' : undefined,
        error: proxyId === unavailableId ? '验收模拟：连接不可达' : undefined,
      }));
    }, ids);

    const jpCard = page.locator('.proxy-card').filter({ hasText: 'filter-jp' });
    await usCard.getByRole('button', { name: '全量检测 filter-us', exact: true }).click();
    await usCard.locator('.status-pill.success').waitFor();
    await jpCard.getByRole('button', { name: '全量检测 filter-jp', exact: true }).click();
    await jpCard.locator('.status-pill.danger').waitFor();

    await search.fill('203.0.113.55');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-us' }).waitFor();
    await capture('01-search-exit-ip');
    await search.press('Escape');
    expect(await search.inputValue()).toBe('');
    expect(await page.locator('.proxy-card').count()).toBe(3);

    const statusFilter = page.getByRole('combobox', { name: '按检测状态筛选' });
    await statusFilter.selectOption('healthy');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-us' }).waitFor();

    await statusFilter.selectOption('unavailable');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-jp' }).waitFor();

    await statusFilter.selectOption('unchecked');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: 'filter-eu' }).waitFor();

    await statusFilter.selectOption('healthy');
    await search.fill('jp');
    await page.getByRole('heading', { name: '没有匹配的代理线路', exact: true }).waitFor();
    await capture('02-no-matches');
    await page.locator('.empty-state').getByRole('button', { name: '清除筛选', exact: true }).click();
    expect(await search.inputValue()).toBe('');
    expect(await statusFilter.inputValue()).toBe('all');
    expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(3);

    await capture('03-proxy-filters-1440');
    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
    });
    await page.waitForTimeout(300);
    await capture('04-proxy-filters-1080');
    const hasHorizontalOverflow = await page.evaluate(() => {
      const content = document.querySelector('.app-content');
      return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ||
        Boolean(content && content.scrollWidth > content.clientWidth + 1);
    });
    expect(hasHorizontalOverflow).toBe(false);
    expect(await pageErrors).toEqual([]);
  }, 90000);
});
