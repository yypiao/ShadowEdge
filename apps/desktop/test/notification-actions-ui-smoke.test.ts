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
  join(process.cwd(), '.context', 'ui-notification-actions');

describe.skipIf(!UI_SMOKE)('Electron 消息来源与页面跳转', () => {
  let electronApp: ElectronApplication | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await electronApp?.close().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('代理异常和离开页面后的 RPA 失败均可回到处理页面', async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-notification-actions-'));
    mkdirSync(artifactDir, { recursive: true });
    electronApp = await _electron.launch({
      executablePath: electronBinary,
      args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
      cwd: dir,
      env: { ...process.env, SHADOWEDGE_KEK: '67'.repeat(32) },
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
      const horizontalOverflow = await page.evaluate(() => {
        const content = document.querySelector('.app-content');
        return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ||
          Boolean(content && content.scrollWidth > content.clientWidth + 1);
      });
      expect(horizontalOverflow, `${name} 出现页面级横向溢出`).toBe(false);
    };
    const openNotifications = async () => {
      await page.locator('.notification-bell').click();
      const dialog = page.getByRole('dialog', { name: '通知中心' });
      await dialog.waitFor({ state: 'visible' });
      return dialog;
    };
    const installUnreachableProxy = async () => {
      await electronApp!.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('proxy:check');
        ipcMain.handle('proxy:check', async (_event, proxyId: string) => ({
          proxyId,
          checkedAt: new Date().toISOString(),
          reachable: false,
          error: '验收模拟：代理连接不可用',
        }));
      });
    };
    const installRpaRuns = async (mode: 'running' | 'error' | 'failed') => {
      await electronApp!.evaluate(({ ipcMain }, nextMode: 'running' | 'error' | 'failed') => {
        ipcMain.removeHandler('rpa:listRuns');
        ipcMain.handle('rpa:listRuns', async () => {
          if (nextMode === 'error') throw new Error('验收模拟：运行列表暂时读取失败');
          return [{
            id: '11111111-1111-4111-8111-111111111111',
            workflowId: '22222222-2222-4222-8222-222222222222',
            profileId: '33333333-3333-4333-8333-333333333333',
            status: nextMode === 'failed' ? 'failed' : 'running',
            error: nextMode === 'failed' ? '验收模拟：任务执行失败' : undefined,
            artifacts: [],
          }];
        });
      }, mode);
    };

    await page.getByRole('heading', { name: '环境管理' }).waitFor();
    await page.getByRole('button', { name: '代理', exact: true }).click();
    const createProxy = async (label: string) => {
      await page.getByRole('button', { name: '新建代理', exact: true }).click();
      const proxyDialog = page.getByRole('dialog').filter({ hasText: '新建代理' });
      await proxyDialog.getByLabel('代理名称', { exact: true }).fill(label);
      await proxyDialog.getByLabel('代理主机', { exact: true }).fill('127.0.0.1');
      await proxyDialog.getByLabel('代理端口', { exact: true }).fill('1');
      await proxyDialog.getByRole('button', { name: '创建代理', exact: true }).click();
      await proxyDialog.waitFor({ state: 'hidden' });
      await page.getByText(label, { exact: true }).waitFor();
    };
    await createProxy('验收-其他线路');
    await createProxy('验收-不可用线路');
    const unavailableCard = page.locator('.proxy-card').filter({ hasText: '验收-不可用线路' });
    await installUnreachableProxy();
    await page.getByRole('button', { name: '全量检测 验收-不可用线路', exact: true }).click();
    await unavailableCard.locator('.status-pill.danger').waitFor();

    await page.getByRole('button', { name: '设置', exact: true }).click();
    let dialog = await openNotifications();
    let proxyMessage = dialog.locator('.notification-item').filter({ hasText: '当前不可用' });
    await proxyMessage.waitFor();
    await expect.poll(() => proxyMessage.evaluate((item) => item.classList.contains('unread'))).toBe(true);
    await capture('01-proxy-source-action');

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    expect(await page.locator('.notification-bell')
      .evaluate((bell) => bell === document.activeElement)).toBe(true);

    dialog = await openNotifications();
    proxyMessage = dialog.locator('.notification-item').filter({ hasText: '当前不可用' });
    await proxyMessage.getByRole('button', { name: '前往代理线路并定位对应线路' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: '代理管理', exact: true }).waitFor();
    await unavailableCard.waitFor();
    await expect.poll(() => unavailableCard.evaluate((card) => card === document.activeElement)).toBe(true);
    expect(await unavailableCard.getAttribute('data-located')).toBe('true');
    await capture('02-proxy-located');
    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
    });
    await page.waitForTimeout(300);
    await capture('02b-proxy-located-1080');

    // 已在代理页时也能定位，并清除会隐藏目标的状态筛选。
    const statusFilter = page.getByRole('combobox', { name: '按检测状态筛选' });
    await statusFilter.selectOption('unchecked');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    expect(await unavailableCard.count()).toBe(0);
    dialog = await openNotifications();
    proxyMessage = dialog.locator('.notification-item').filter({ hasText: '当前不可用' });
    await proxyMessage.getByRole('button', { name: '前往代理线路并定位对应线路' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await expect.poll(() => statusFilter.inputValue()).toBe('all');
    await expect.poll(() => unavailableCard.count()).toBe(1);
    await expect.poll(() => unavailableCard.evaluate((card) => card === document.activeElement)).toBe(true);

    await installRpaRuns('running');
    await page.getByRole('button', { name: '自动化', exact: true }).click();
    await page.locator('.run-item .status-pill.running').waitFor();
    await page.getByRole('button', { name: '设置', exact: true }).click();

    await installRpaRuns('error');
    await page.getByText('验收模拟：运行列表暂时读取失败', { exact: false }).waitFor();
    // 让后台至少再轮询一次，确认连续读取失败不会反复写入消息中心。
    await page.waitForTimeout(2200);

    await installRpaRuns('failed');
    await page.locator('.notification-bell').click();
    dialog = page.getByRole('dialog', { name: '通知中心' });
    await dialog.waitFor({ state: 'visible' });
    const rpaMessage = dialog.locator('.notification-item')
      .filter({ hasText: '个 RPA 任务运行失败' });
    await rpaMessage.waitFor();
    const pollErrors = dialog.locator('.notification-item')
      .filter({ hasText: '运行列表暂时读取失败' });
    expect(await pollErrors.count()).toBe(1);
    await capture('03-rpa-background-failure');

    await rpaMessage.getByRole('button', { name: '前往自动化处理这条消息' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: '自动化工作流' }).waitFor();
    await page.locator('.run-item .status-pill.failed').waitFor();
    await page.getByText('验收模拟：任务执行失败', { exact: false }).waitFor();

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
    });
    await page.waitForTimeout(300);
    await capture('04-rpa-page-1080');
    const mainWidthBeforeDialog = await page.locator('.app-main')
      .evaluate((main) => main.clientWidth);
    dialog = await openNotifications();
    expect(await page.locator('.app-main').evaluate((main) => main.clientWidth))
      .toBe(mainWidthBeforeDialog);
    await capture('05-narrow-notification-list');
    const dialogBox = await dialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    if (dialogBox) {
      expect(dialogBox.x).toBeGreaterThanOrEqual(0);
      expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(1080);
      expect(dialogBox.y).toBeGreaterThanOrEqual(0);
      expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(760);
    }

    await dialog.getByRole('button', { name: '全部标为已读', exact: true }).click();
    expect(await dialog.locator('.notification-item.unread').count()).toBe(0);
    await dialog.getByRole('button', { name: '完成', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    expect(pageErrors).toEqual([]);
  }, 90000);
});
