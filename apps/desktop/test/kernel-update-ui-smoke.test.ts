import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const ENABLED = process.env.SHADOWEDGE_KERNEL_UPDATE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const repositoryRoot = join(appRoot, '../..');
const VERSION = '2.0.0-ui-smoke';

type ReleaseMode = 'empty' | 'available' | 'forbidden' | 'offline';

describe.skipIf(!ENABLED)('真实 Electron 内核在线更新闭环', () => {
  it('覆盖检查、权限、哈希失败、取消续传、安装、离线和响应式布局', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shadowedge-kernel-update-ui-'));
    const artifacts = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifacts) mkdirSync(artifacts, { recursive: true });
    const { privateKey, publicKey } = createKeyPair();
    const archive = makeSignedPackage(root, privateKey);
    const archiveBytes = await import('node:fs/promises').then((fs) => fs.readFile(archive));
    const correctSha = createHash('sha256').update(archiveBytes).digest('hex');
    const pageErrors: string[] = [];
    const requests: string[] = [];
    let mode: ReleaseMode = 'empty';
    let badHash = false;
    let slow = false;
    let electronApp: ElectronApplication | undefined;
    let server: ReturnType<typeof createServer> | undefined;

    const release = () => ({
      releaseVersion: VERSION,
      releaseCode: 2,
      chromiumVersion: '156.0.8078.91',
      patchRevision: 2,
      severity: 'recommended',
      releaseNotes: '真实 Electron 验收：包含下载、校验和安装。',
      artifact: {
        platform: 'macos',
        arch: process.arch,
        fileName: 'kernel-ui-smoke.zip',
        sizeBytes: archiveBytes.length,
        sha256: badHash ? '0'.repeat(64) : correctSha,
        downloadUrl: '/kernel.zip',
      },
    });

    try {
      server = createServer((request, response) => {
        requests.push(`${request.method} ${request.url} range=${request.headers.range ?? ''}`);
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/v1/kernel/releases/latest') {
          if (mode === 'offline') return sendError(response, 503, 'E_AUTH_SERVICE_UNAVAILABLE', '发布服务暂不可用');
          if (mode === 'forbidden' || url.searchParams.get('channel') !== 'stable') {
            return sendError(response, 403, 'E_PERMISSION_DENIED', '当前账号无权访问该内核渠道');
          }
          if (mode === 'empty') {
            return sendJson(response, 200, {
              release: null, updateAvailable: false, checkedAt: new Date().toISOString(),
            });
          }
          const info = release();
          info.artifact.downloadUrl = `http://${request.headers.host}/kernel.zip`;
          return sendJson(response, 200, {
            release: info, updateAvailable: true, checkedAt: new Date().toISOString(),
          });
        }
        if (url.pathname.startsWith('/v1/kernel/releases/')) {
          if (mode === 'offline') return sendError(response, 503, 'E_AUTH_SERVICE_UNAVAILABLE', '发布服务暂不可用');
          const info = release();
          info.artifact.downloadUrl = `http://${request.headers.host}/kernel.zip`;
          return sendJson(response, 200, { release: info });
        }
        if (url.pathname === '/kernel.zip') {
          if (request.headers.range) {
            const match = request.headers.range.match(/^bytes=(\d+)-$/);
            const start = match ? Number(match[1]) : 0;
            if (!match || start >= archiveBytes.length) {
              response.writeHead(416);
              response.end();
              return;
            }
            if (!slow) {
              response.writeHead(206, {
                'Content-Range': `bytes ${start}-${archiveBytes.length - 1}/${archiveBytes.length}`,
                'Content-Length': String(archiveBytes.length - start),
              });
              response.end(archiveBytes.subarray(start));
              return;
            }
            response.writeHead(206, {
              'Content-Range': `bytes ${start}-${archiveBytes.length - 1}/${archiveBytes.length}`,
              'Content-Length': String(archiveBytes.length - start),
            });
            streamSlowly(response, archiveBytes, start);
            return;
          }
          if (slow) {
            response.writeHead(200, { 'Content-Length': String(archiveBytes.length) });
            streamSlowly(response, archiveBytes, 0);
            return;
          }
          response.writeHead(200, { 'Content-Length': String(archiveBytes.length) });
          response.end(archiveBytes);
          return;
        }
        sendJson(response, 404, { code: 'E_NOT_FOUND', message: 'not found' });
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(root, 'electron-data')}`],
        cwd: root,
        env: {
          ...process.env,
          SHADOWEDGE_KEK: '68'.repeat(32),
          SHADOWEDGE_SERVER_URL: origin,
          SHADOWEDGE_KERNEL_PUBLIC_KEY: publicKey,
        },
      });
      const page = await electronApp.firstWindow();
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('heading', { name: '账号与云同步', exact: true }).waitFor();
      const panel = page.locator('.kernel-update-panel');
      await panel.scrollIntoViewIfNeeded();
      await page.locator('.kernel-overview').waitFor();
      await screenshot(page, artifacts, '01-update-idle.png');

      await panel.getByRole('button', { name: '检查内核更新', exact: true }).click();
      await panel.getByText('当前渠道暂无发布版本', { exact: false }).waitFor();
      await screenshot(page, artifacts, '02-update-empty.png');

      const channelDetails = panel.locator('.kernel-channel-details');
      await channelDetails.locator('summary').click();
      await panel.locator('#kernel-update-channel').selectOption('beta');
      await panel.getByRole('button', { name: '检查所选渠道', exact: true }).click();
      await panel.getByText('请先登录账号', { exact: false }).waitFor();
      await screenshot(page, artifacts, '03-update-forbidden.png');

      mode = 'available';
      badHash = true;
      await panel.locator('#kernel-update-channel').selectOption('stable');
      await panel.getByRole('button', { name: '检查所选渠道', exact: true }).click();
      await panel.getByRole('button', { name: /下载内核/ }).waitFor();
      await channelDetails.locator('summary').click();
      await screenshot(page, artifacts, '04-update-available.png');

      await panel.getByRole('button', { name: /下载内核/ }).click();
      await panel.getByText('内核包 SHA-256 校验失败', { exact: false }).waitFor({ timeout: 30000 });
      await screenshot(page, artifacts, '05-update-hash-error.png');

      badHash = false;
      slow = true;
      await panel.getByRole('button', { name: '重新下载', exact: true }).click();
      await panel.locator('.kernel-download-progress').waitFor();
      await page.waitForTimeout(450);
      await screenshot(page, artifacts, '06-update-downloading.png');
      await panel.getByRole('button', { name: '取消下载', exact: true }).click();
      await panel.getByText('下载已取消，可重试继续', { exact: false }).waitFor({ timeout: 15000 });
      await screenshot(page, artifacts, '07-update-cancelled.png');

      const resume = panel.getByRole('button', { name: '继续下载', exact: true });
      resume.focus();
      await page.waitForTimeout(150);
      await page.keyboard.press('Space');
      await panel.getByRole('button', { name: '安装已下载内核', exact: true }).waitFor({ timeout: 30000 });
      await screenshot(page, artifacts, '08-update-ready.png');
      expect(requests.some((value) => value.includes('range=bytes='))).toBe(true);
      expect(pageErrors).toEqual([]);

      await panel.getByRole('button', { name: '安装已下载内核', exact: true }).click();
      await panel.getByText('已安装并激活', { exact: false }).waitFor({ timeout: 30000 });
      await screenshot(page, artifacts, '09-update-installed.png');

      await page.locator('.advanced-maintenance summary').click();
      await page.locator('.installation-list').waitFor();
      const installationText = await page.locator('.installation-list').innerText();
      expect(installationText).toContain(VERSION);
      await screenshot(page, artifacts, '10-update-installation-list.png');

      mode = 'offline';
      await channelDetails.locator('summary').click();
      const retryChannel = panel.getByRole('button', { name: '检查所选渠道', exact: true });
      expect(await retryChannel.isEnabled()).toBe(true);
      await retryChannel.click();
      await panel.getByText('发布服务暂不可用', { exact: false }).waitFor({ timeout: 15000 });
      await screenshot(page, artifacts, '11-update-offline.png');

      await resizeWindow(electronApp, 1080, 680);
      await page.waitForTimeout(200);
      expect(await hasHorizontalOverflow(page)).toBe(false);
      await page.locator('#browser-kernel').scrollIntoViewIfNeeded();
      await screenshot(page, artifacts, '12-update-1080x680.png');
      await resizeWindow(electronApp, 1440, 900);
      expect(await hasHorizontalOverflow(page)).toBe(false);
      expect(pageErrors).toEqual([]);

      if (artifacts) {
        writeFileSync(join(artifacts, 'requests.json'), JSON.stringify(requests, null, 2));
        writeFileSync(join(artifacts, 'result.json'), JSON.stringify({
          version: VERSION, archiveBytes: archiveBytes.length, sha256: correctSha,
          pageErrors, status: 'passed',
        }, null, 2));
      }
    } finally {
      await electronApp?.close().catch(() => undefined);
      await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
      rmSync(root, { recursive: true, force: true });
    }
  }, 180000);
});

function createKeyPair(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function makeSignedPackage(root: string, privateKey: string): string {
  const packageRoot = join(root, 'kernel-root');
  const executable = process.platform === 'darwin'
    ? join(packageRoot, 'Chromium.app/Contents/MacOS/Chromium')
    : join(packageRoot, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
  mkdirSync(join(executable, '..'), { recursive: true });
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(executable, 0o700);
  writeFileSync(join(packageRoot, 'payload.bin'), randomBytes(512 * 1024));
  const keyPath = join(root, 'kernel-private.pem');
  const archive = join(root, `${VERSION}.zip`);
  writeFileSync(keyPath, privateKey, { mode: 0o600 });
  execFileSync(process.execPath, [
    join(repositoryRoot, 'scripts/package-kernel.mjs'),
    '--root', packageRoot, '--kernel-version', VERSION, '--private-key', keyPath, '--output', archive,
  ], { stdio: 'pipe' });
  return archive;
}

function streamSlowly(response: ServerResponse, bytes: Buffer, start: number): void {
  let offset = start;
  const timer = setInterval(() => {
    if (response.destroyed) {
      clearInterval(timer);
      return;
    }
    if (offset >= bytes.length) {
      clearInterval(timer);
      response.end();
      return;
    }
    const end = Math.min(offset + 16 * 1024, bytes.length);
    response.write(bytes.subarray(offset, end));
    offset = end;
  }, 60);
  response.on('close', () => clearInterval(timer));
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { code, message, retryable: status >= 500 });
}

async function resizeWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
  }, { width, height });
}

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
}

async function screenshot(page: Page, directory: string | undefined, name: string): Promise<void> {
  if (!directory) return;
  await page.screenshot({ path: join(directory, name) });
}
