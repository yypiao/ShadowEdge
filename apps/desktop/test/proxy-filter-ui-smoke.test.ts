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

describe.skipIf(!UI_SMOKE)('Electron 代理线路 IP 搜索、快捷键、状态筛选与延迟检测', () => {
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
    await usCard.getByRole('button', { name: '线路检测 filter-us', exact: true }).click();
    await usCard.locator('.status-pill.success').waitFor();
    await jpCard.getByRole('button', { name: '线路检测 filter-jp', exact: true }).click();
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

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1440, 900);
    });
    await electronApp.evaluate(({ ipcMain }, entries: Array<{ id: string; label: string }>) => {
      const usId = entries.find((entry) => entry.label === 'filter-us')?.id;
      const jpId = entries.find((entry) => entry.label === 'filter-jp')?.id;
      const euId = entries.find((entry) => entry.label === 'filter-eu')?.id;
      ipcMain.removeHandler('proxy:checkMany');
      ipcMain.handle('proxy:checkMany', async (
        event,
        input: { proxyIds: string[]; mode?: 'full' | 'latency' },
      ) => {
        if (input.proxyIds.length !== entries.length) {
          throw new Error(`全部检测应覆盖 ${entries.length} 条线路，实际为 ${input.proxyIds.length}`);
        }
        if (input.mode === 'latency') {
          return Promise.all(input.proxyIds.map(async (proxyId, index) => {
            await new Promise<void>((resolve) => setTimeout(resolve, 500 + index * 1500));
            const latencyMs = proxyId === usId ? 111 : proxyId === jpId ? 222 : 333;
            const health = {
              proxyId,
              checkedAt: new Date().toISOString(),
              reachable: true,
              latencyMs,
            };
            event.sender.send('proxy:latency', health);
            return { ok: true, value: health };
          }));
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 600));
        return input.proxyIds.map((proxyId) => {
          if (proxyId === euId) {
            return {
              ok: false,
              error: { code: 'E_PROXY_INVALID', message: '验收模拟：批量检测异常', retryable: false },
            };
          }
          return {
            ok: true,
            value: {
              proxyId,
              checkedAt: new Date().toISOString(),
              reachable: true,
              latencyMs: proxyId === usId ? 132 : 156,
              error: undefined,
            },
          };
        });
      });
    }, ids);

    await search.fill('filter-us');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    const checkAll = page.getByRole('button', { name: '全部检测所有线路', exact: true });
    await checkAll.click();
    await expect.poll(() => checkAll.isDisabled()).toBe(true);
    await expect.poll(() => checkAll.textContent()).toContain('全部检测中…');
    await capture('04-check-all-progress');
    await page.getByText('全部检测完成：可用 2，不可用 0，检测失败 1', { exact: true }).waitFor();
    await search.fill('');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(3);
    await jpCard.locator('.status-pill.success').waitFor();
    const euCard = page.locator('.proxy-card').filter({ hasText: 'filter-eu' });
    await euCard.getByText('验收模拟：批量检测异常', { exact: true }).waitFor();
    await capture('05-check-all-complete');

    await page.getByRole('button', { name: '环境管理', exact: true }).click();
    await profileCard.getByRole('button', { name: '编辑', exact: true }).click();
    const primarySelect = editor.getByLabel('编辑环境代理', { exact: true });
    const jpOption = await primarySelect.locator('option').filter({ hasText: 'filter-jp' })
      .first().getAttribute('value');
    if (!jpOption) throw new Error('找不到 filter-jp 的代理选项');

    const removedLatencyAction = '__shadowedge_proxy_latency_check__';
    expect(await primarySelect.locator(`option[value="${removedLatencyAction}"]`).count()).toBe(0);
    const batchLatencyButton = editor.getByRole('button', {
      name: '全部延迟检测编辑备用代理', exact: true,
    });
    const backupSelect = editor.getByLabel('编辑备用代理', { exact: true });
    const singleLatencyButton = editor.getByRole('button', {
      name: '延迟检测编辑环境代理', exact: true,
    });
    const singleFullButton = editor.getByRole('button', {
      name: '全量检测编辑环境代理', exact: true,
    });
    await batchLatencyButton.click();
    await expect.poll(() => batchLatencyButton.isDisabled()).toBe(true);
    await expect.poll(() => primarySelect.isEnabled()).toBe(true);
    await expect.poll(() => backupSelect.isEnabled()).toBe(true);
    await expect.poll(() => singleLatencyButton.isEnabled()).toBe(true);
    await expect.poll(() => singleFullButton.isEnabled()).toBe(true);
    await expect.poll(async () =>
      (await page.locator('.proxy-batch-progress').textContent())?.includes('已完成 1/3'),
    { timeout: 5000 }).toBe(true);
    await primarySelect.selectOption(jpOption);
    expect(await primarySelect.inputValue()).toBe(jpOption);
    await capture('05b-batch-latency-nonblocking');
    await page.getByText('延迟检测完成：3 条线路，超时 0 条，检测失败 0 条', { exact: true }).waitFor();
    await expect.poll(async () =>
      (await primarySelect.locator(`option[value="${jpOption}"]`).textContent())?.includes('延迟 222 ms'))
      .toBe(true);

    await electronApp.evaluate(({ ipcMain }, jpId: string | undefined) => {
      const attempts = new Map<string, number>();
      ipcMain.removeHandler('proxy:checkRoute');
      ipcMain.handle('proxy:checkRoute', async (
        event,
        input: { proxyId: string; mode?: 'full' | 'latency' },
      ) => {
        if (input.mode !== 'latency') throw new Error('本用例只应触发延迟检测');
        await new Promise<void>((resolve) => setTimeout(resolve, 400));
        const attempt = (attempts.get(input.proxyId) ?? 0) + 1;
        attempts.set(input.proxyId, attempt);
        if (input.proxyId === jpId && attempt === 1) {
          const health = {
            proxyId: input.proxyId,
            checkedAt: new Date().toISOString(),
            reachable: false,
            error: '验收模拟：延迟探测超时',
          };
          event.sender.send('proxy:latency', health);
          return health;
        }
        const health = {
          proxyId: input.proxyId,
          checkedAt: new Date().toISOString(),
          reachable: true,
          latencyMs: input.proxyId === jpId ? 96 : 132,
        };
        event.sender.send('proxy:latency', health);
        return health;
      });
    }, jpOption);

    await primarySelect.selectOption(jpOption);
    const latencyButton = singleLatencyButton;
    const fullButton = singleFullButton;
    await latencyButton.click();
    await expect.poll(() => latencyButton.isDisabled()).toBe(true);
    await expect.poll(() => fullButton.isDisabled()).toBe(true);
    await editor.getByText('连接不可用 · 超时：验收模拟：延迟探测超时', { exact: true }).waitFor();
    await capture('06-latency-unavailable');

    await latencyButton.focus();
    await page.keyboard.press('Enter');
    await editor.getByText('延迟 96 ms', { exact: true }).waitFor();
    await expect.poll(async () =>
      (await primarySelect.locator(`option[value="${jpOption}"]`).textContent())?.includes('延迟 96 ms'))
      .toBe(true);
    await capture('07-latency-success');

    const usOption = await primarySelect.locator('option').filter({ hasText: 'filter-us' })
      .first().getAttribute('value');
    if (!usOption) throw new Error('找不到 filter-us 的代理选项');
    await primarySelect.selectOption(usOption);
    await expect.poll(() => editor.getByText('延迟 96 ms', { exact: true }).count()).toBe(0);
    await latencyButton.click();
    await editor.getByText('延迟 132 ms', { exact: true }).waitFor();
    await editor.getByRole('button', { name: '取消', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '代理', exact: true }).click();
    await expect.poll(() => usCard.locator('.proxy-latency').textContent()).toBe('延迟 132 ms');
    await expect.poll(() => jpCard.locator('.proxy-latency').textContent()).toBe('延迟 96 ms');
    await expect.poll(() => euCard.locator('.proxy-latency').textContent()).toBe('延迟 333 ms');
    await capture('08-shared-latency-ms');

    expect(await pageErrors).toEqual([]);
  }, 150000);
});
