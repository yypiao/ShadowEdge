import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron, chromium, type Browser, type ElectronApplication, type Locator, type Page } from 'patchright';
import { expect as expectBrowser } from 'patchright/test';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const KEK = '66'.repeat(32);
const PROFILE_NAME = 'downloads-ui';

describe.skipIf(!SMOKE)('Electron 下载记录与文件定位 UI', () => {
  it('空态、错误重试、真实下载、Finder 定位、浏览器下载页和加密快照均有明确反馈', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-downloads-ui-'));
    const userDataDir = join(dir, 'electron-data');
    const profilesRoot = join(userDataDir, 'profiles');
    const downloadsDir = join(dir, 'user-downloads');
    const downloadedPath = join(downloadsDir, 'ui-quarterly-report.txt');
    const movedPath = join(dir, 'ui-quarterly-report.moved.txt');
    const revealLog = join(dir, 'reveal.log');
    const openFolderLog = join(dir, 'open-folder.log');
    const failureMarker = join(dir, 'fail-open-folder');
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });

    let electronApp: ElectronApplication | undefined;
    let connection: Browser | undefined;
    let appPage: Page;
    let server: Server | undefined;
    let cdpPort = 0;
    let kernelExecutable = executablePath!;

    const capture = async (name: string) => {
      if (!artifactDir) return;
      await appPage.bringToFront();
      await appPage.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: false });
    };

    const patchShell = async () => {
      await electronApp!.evaluate(async (electron, paths) => {
        const { appendFileSync, existsSync } =
          process.getBuiltinModule('node:fs') as typeof import('node:fs');
        Object.defineProperty(electron.shell, 'showItemInFolder', {
          configurable: true,
          value: (filePath: string) => appendFileSync(paths.revealLog, `${filePath}\n`),
        });
        Object.defineProperty(electron.shell, 'openPath', {
          configurable: true,
          value: async (directory: string) => {
            appendFileSync(paths.openFolderLog, `${directory}\n`);
            await new Promise((resolve) => setTimeout(resolve, 450));
            return existsSync(paths.failureMarker) ? 'simulated permission failure' : '';
          },
        });
      }, { revealLog, openFolderLog, failureMarker });
    };

    const launchApp = async () => {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${userDataDir}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KERNEL_EXECUTABLE: kernelExecutable,
          SHADOWEDGE_DOWNLOADS_DIR: downloadsDir,
          SHADOWEDGE_KEK: KEK,
        },
      });
      appPage = await electronApp.firstWindow();
      await appPage.getByRole('button', { name: '环境管理', exact: true }).click();
      await patchShell();
    };

    const profileCard = () => appPage.locator('article').filter({ hasText: PROFILE_NAME });

    const openDownloads = async (): Promise<Locator> => {
      await appPage.getByRole('button', { name: `下载记录 ${PROFILE_NAME}`, exact: true }).click();
      const dialog = appPage.getByRole('dialog', { name: '下载记录', exact: true });
      await dialog.waitFor();
      return dialog;
    };

    const waitForItem = async (dialog: Locator) => {
      await expect.poll(() => dialog.locator('.download-item').count(), { timeout: 30000 })
        .toBeGreaterThan(0);
      return dialog.locator('.download-item').first();
    };

    const assertDialogFits = async (dialog: Locator) => {
      const box = await dialog.boundingBox();
      const viewport = await appPage.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height + 1);
      const sizes = await dialog.evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      }));
      expect(sizes.scrollWidth).toBeLessThanOrEqual(sizes.clientWidth + 1);
      expect(sizes.scrollHeight).toBeLessThanOrEqual(sizes.clientHeight + 1);
    };

    try {
      server = createServer((request, response) => {
        const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
        if (path === '/report') {
          response.writeHead(200, {
            'content-type': 'text/plain; charset=utf-8',
            'content-disposition': 'attachment; filename="ui-quarterly-report.txt"',
          });
          response.end('downloads-ui-content');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><a id="report" href="/report" download="ui-quarterly-report.txt">Download report</a>');
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', () => resolve());
      });
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      cdpPort = await availablePort();
      const kernelWrapper = join(dir, 'chromium-test-wrapper.sh');
      writeFileSync(kernelWrapper, `#!/bin/sh\nexec "${executablePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort} "$@"\n`, { mode: 0o700 });
      kernelExecutable = kernelWrapper;

      await launchApp();
      await appPage.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await appPage.getByPlaceholder('例如：美区亚马逊-01').fill(PROFILE_NAME);
      await appPage.getByLabel('启动页面', { exact: true }).fill(origin);
      await appPage.getByRole('button', { name: '创建环境', exact: true }).click();
      await profileCard().waitFor();

      let dialog = await openDownloads();
      await dialog.getByText('还没有下载记录', { exact: true }).waitFor();
      expect(await dialog.getByRole('button', { name: '环境未运行', exact: true }).isDisabled()).toBe(true);
      await expectBrowser(dialog.getByRole('button', { name: '关闭下载记录', exact: true })).toBeFocused();
      await appPage.keyboard.press('Shift+Tab');
      expect((await appPage.evaluate(() => document.activeElement?.textContent)) ?? '').toContain('关闭');
      await appPage.keyboard.press('Tab');
      await expectBrowser(dialog.getByRole('button', { name: '关闭下载记录', exact: true })).toBeFocused();
      await assertDialogFits(dialog);
      await capture('02-empty');
      await appPage.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await expectBrowser(appPage.getByRole('button', { name: `下载记录 ${PROFILE_NAME}`, exact: true })).toBeFocused();

      await appPage.getByRole('group', { name: '环境列表显示方式' }).getByRole('button', { name: '列表' }).click();
      dialog = await openDownloads();
      await dialog.getByText('还没有下载记录', { exact: true }).waitFor();
      await capture('03-table-entry-empty');
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await appPage.getByRole('group', { name: '环境列表显示方式' }).getByRole('button', { name: '卡片' }).click();

      writeFileSync(failureMarker, 'fail');
      dialog = await openDownloads();
      const folderButton = dialog.getByRole('button', { name: '下载目录', exact: true });
      await folderButton.click();
      const opening = dialog.getByRole('button', { name: '打开中…', exact: true });
      await expectBrowser(opening).toBeVisible();
      expect(await opening.isDisabled()).toBe(true);
      expect(await dialog.getByRole('button', { name: '刷新', exact: true }).isDisabled()).toBe(true);
      await appPage.locator('.toast-error').filter({ hasText: '无法打开下载目录，请重试' }).waitFor();
      await capture('04-open-folder-error');
      rmSync(failureMarker);
      await dialog.getByRole('button', { name: '下载目录', exact: true }).click();
      await appPage.locator('.toast-info').filter({ hasText: '已打开下载目录' }).waitFor();
      expect(readFileSync(openFolderLog, 'utf8')).toContain(downloadsDir);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();

      const card = profileCard();
      await card.getByRole('button', { name: '启动', exact: true }).click();
      await card.getByText('● 运行中', { exact: true }).waitFor({ timeout: 30000 });
      const db = new DatabaseSync(join(userDataDir, 'shadowedge.db'), { readOnly: true });
      const profileRow = db.prepare('SELECT id FROM profiles WHERE name = ?').get(PROFILE_NAME) as { id: string } | undefined;
      db.close();
      expect(profileRow).toBeDefined();
      const profileDir = join(profilesRoot, profileRow!.id);
      const historyPath = join(profileDir, 'Default', 'History');

      connection = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      const context = connection.contexts()[0]!;
      const browserPage = context.pages().find((page) => page.url().startsWith(origin));
      expect(browserPage).toBeDefined();
      const cdp = await connection.newBrowserCDPSession();
      await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow', downloadPath: downloadsDir, eventsEnabled: false,
      });
      await browserPage!.getByRole('link', { name: 'Download report', exact: true }).click();
      await expect.poll(() => existsSync(downloadedPath) ? readFileSync(downloadedPath, 'utf8') : '', {
        timeout: 30000,
      }).toBe('downloads-ui-content');

      dialog = await openDownloads();
      let item = await waitForItem(dialog);
      await expectBrowser(item.getByText('ui-quarterly-report.txt', { exact: true })).toBeVisible();
      expect(await dialog.innerText()).not.toContain(dir);
      const pageButton = dialog.getByRole('button', { name: '浏览器下载页', exact: true });
      expect(await pageButton.isEnabled()).toBe(true);
      await pageButton.click();
      await appPage.locator('.toast-info').filter({ hasText: '已打开浏览器下载页' }).waitFor();
      await expect.poll(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return targetInfos.some((target) => target.type === 'page' &&
          (target.url === 'chrome://downloads' || target.url.startsWith('chrome://downloads/')));
      }).toBe(true);
      await appPage.bringToFront();

      await item.getByRole('button', { name: '在文件夹中显示', exact: true }).click();
      await appPage.locator('.toast-info').filter({ hasText: '已请求在文件夹中显示 ui-quarterly-report.txt' }).waitFor();
      await expect.poll(() => existsSync(revealLog) ? readFileSync(revealLog, 'utf8') : '').toContain(downloadedPath);
      await appPage.setViewportSize({ width: 1080, height: 680 });
      await assertDialogFits(dialog);
      await capture('05-download-ready');

      renameSync(downloadedPath, movedPath);
      await dialog.getByRole('button', { name: '刷新', exact: true }).click();
      await item.getByText('原文件已移动或清理', { exact: true }).waitFor();
      const missingButton = item.getByRole('button', { name: '文件不存在', exact: true });
      expect(await missingButton.isDisabled()).toBe(true);
      await capture('06-file-missing');
      renameSync(movedPath, downloadedPath);
      await dialog.getByRole('button', { name: '刷新', exact: true }).click();
      await expect.poll(() => missingButton.count()).toBe(0);
      item = dialog.locator('.download-item').first();
      expect(await item.getByRole('button', { name: '在文件夹中显示', exact: true }).isEnabled()).toBe(true);

      chmodSync(historyPath, 0o000);
      await dialog.getByRole('button', { name: '刷新', exact: true }).click();
      await dialog.getByText('下载记录暂时无法读取', { exact: true }).waitFor();
      await capture('07-history-error');
      chmodSync(historyPath, 0o600);
      await dialog.getByRole('button', { name: '重新加载', exact: true }).click();
      await item.waitFor();
      await dialog.getByText('原文件已移动或清理', { exact: false }).waitFor({ state: 'hidden' });
      await capture('08-history-retry-success');
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();

      await connection.close().catch(() => undefined);
      connection = undefined;
      await card.getByRole('button', { name: '停止', exact: true }).click();
      await card.getByText('● 空闲', { exact: true }).waitFor({ timeout: 30000 });
      await expect.poll(() => existsSync(profileDir)).toBe(false);

      dialog = await openDownloads();
      item = await waitForItem(dialog);
      await expectBrowser(item.getByText('ui-quarterly-report.txt', { exact: true })).toBeVisible();
      expect(await dialog.getByRole('button', { name: '环境未运行', exact: true }).isDisabled()).toBe(true);
      await capture('09-encrypted-snapshot');
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();

      await electronApp.close();
      electronApp = undefined;
      await launchApp();
      dialog = await openDownloads();
      item = await waitForItem(dialog);
      await expectBrowser(item.getByText('ui-quarterly-report.txt', { exact: true })).toBeVisible();
      await capture('10-snapshot-after-restart');
    } catch (error) {
      if (artifactDir && appPage!) {
        await appPage.screenshot({ path: join(artifactDir, 'debug-downloads-ui.png'), fullPage: true }).catch(() => undefined);
      }
      throw error;
    } finally {
      await connection?.close().catch(() => undefined);
      await electronApp?.close().catch(() => undefined);
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});

async function availablePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}
