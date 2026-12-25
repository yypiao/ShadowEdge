import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
  join(process.cwd(), '.context', 'ui-proxy-source-batch-delete');

describe.skipIf(!UI_SMOKE)('Electron 代理来源筛选、文件名搜索与批量删除 Clash 代理', () => {
  let electronApp: ElectronApplication | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await electronApp?.close().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('支持按来源筛选本地 Clash / 手动配置、按文件名搜索、全选筛选结果并批量删除', async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-source-ui-'));
    mkdirSync(artifactDir, { recursive: true });
    const configPath = join(dir, 'clash-verge.yaml');
    writeFileSync(configPath, [
      'proxies:',
      '  - name: 香港节点-01',
      '    type: vless',
      '    server: hk.invalid',
      '    port: 443',
      '  - name: 东京节点-02',
      '    type: ss',
      '    server: jp.invalid',
      '    port: 443',
      '    cipher: aes-128-gcm',
      '    password: clash-secret-must-not-persist',
    ].join('\n'), { mode: 0o600 });

    electronApp = await _electron.launch({
      executablePath: electronBinary,
      args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
      cwd: dir,
      env: {
        ...process.env,
        SHADOWEDGE_KEK: '71'.repeat(32),
        SHADOWEDGE_CLASH_VERGE_CONFIG: configPath,
        SHADOWEDGE_MIHOMO_BINARY: join(dir, 'not-used'),
      },
    });
    const page = await electronApp.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    const dismissToasts = async () => {
      await page.locator('.toast').evaluateAll((toasts) => {
        for (const toast of toasts) {
          if (toast instanceof HTMLButtonElement) toast.click();
        }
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

    // 通过真实主进程 IPC 从本地 Clash 配置添加两条 Clash 节点，并手动新建一条手动代理
    await electronApp.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('找不到主窗口');
      await win.webContents.executeJavaScript(`(async () => {
        await window.shadowedge.api['clashVerge:selectNode']('香港节点-01');
        await window.shadowedge.api['clashVerge:selectNode']('东京节点-02');
      })()`);
    });

    await page.getByRole('button', { name: '代理', exact: true }).click();
    await page.getByRole('button', { name: '新建代理', exact: true }).click();
    const createDialog = page.getByRole('dialog').filter({ hasText: '新建代理' });
    await createDialog.getByLabel('代理名称', { exact: true }).fill('自建美区-office.yaml');
    await createDialog.getByLabel('代理主机', { exact: true }).fill('10.40.0.1');
    await createDialog.getByLabel('代理端口', { exact: true }).fill('1080');
    await createDialog.getByRole('button', { name: '创建代理', exact: true }).click();
    await createDialog.waitFor({ state: 'hidden' });

    await expect.poll(() => page.locator('.proxy-card').count()).toBe(3);
    await page.locator('.proxy-card').filter({ hasText: 'Clash · 香港节点-01' })
      .locator('.proxy-source-badge.clash').getByText('本地 Clash', { exact: true }).waitFor();
    await page.locator('.proxy-card').filter({ hasText: '自建美区-office.yaml' })
      .locator('.proxy-source-badge.manual').getByText('手动配置', { exact: true }).waitFor();
    await capture('01-all-sources-1440');

    // 验证 1080px 窄屏无横向溢出
    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
    });
    await page.waitForTimeout(250);
    const hasOverflow1080 = await page.evaluate(() => {
      const content = document.querySelector('.app-content');
      return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ||
        Boolean(content && content.scrollWidth > content.clientWidth + 1);
    });
    expect(hasOverflow1080).toBe(false);
    await capture('02-all-sources-1080');

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1440, 900);
    });

    // 验证文件名 / 节点名搜索与空状态
    const search = page.getByLabel('搜索代理', { exact: true });
    await search.fill('office.yaml');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: '自建美区-office.yaml' }).waitFor();

    await search.fill('clash-verge.yaml');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(2);
    await page.locator('.proxy-filter-bar').getByRole('button', { name: '清除筛选', exact: true }).click();
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(3);

    // 验证按来源筛选 -> 本地 Clash -> 全选当前筛选 -> 批量删除（先取消，再确认）
    const sourceFilter = page.getByRole('combobox', { name: '按来源筛选' });
    await sourceFilter.selectOption('manual');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);

    await sourceFilter.selectOption('clash-verge');
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(2);

    const selectAll = page.getByLabel('全选当前代理', { exact: true });
    await selectAll.check();
    await page.getByText('已选 2 项', { exact: true }).waitFor();
    await capture('03-clash-filtered-selected');

    const batchDeleteButton = page.getByRole('button', { name: '批量删除 (2)', exact: true });
    await batchDeleteButton.click();
    const confirmDialog = page.getByRole('dialog', { name: '批量删除代理？' });
    await confirmDialog.getByText('本地 Clash 2 条', { exact: false }).waitFor();
    await capture('04-batch-delete-confirm');

    // 先取消
    await confirmDialog.getByRole('button', { name: '取消', exact: true }).click();
    await confirmDialog.waitFor({ state: 'hidden' });
    expect(await page.locator('.proxy-card').count()).toBe(2);

    // 再确认批量删除全部本地 Clash 代理
    await batchDeleteButton.click();
    await confirmDialog.getByRole('button', { name: '删除 2 条代理', exact: true }).click();
    await confirmDialog.waitFor({ state: 'hidden' });
    await page.getByText('已批量删除 2 条代理', { exact: true }).waitFor();
    await page.getByRole('heading', { name: '没有匹配的代理线路', exact: true }).waitFor();
    await capture('05-clash-deleted-empty-filter');

    // 清除筛选后仅剩手动配置代理
    await page.locator('.empty-state').getByRole('button', { name: '清除筛选', exact: true }).click();
    await expect.poll(() => page.locator('.proxy-card').count()).toBe(1);
    await page.locator('.proxy-card').filter({ hasText: '自建美区-office.yaml' }).waitFor();
    await capture('06-remaining-manual-proxy');

    expect(pageErrors).toEqual([]);
  }, 150000);
});
