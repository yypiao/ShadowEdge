import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_SETTINGS_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const EMAIL = 'settings-ui@example.com';
const PASSWORD = 'settings-test-password';
const NOW = '2026-12-03T09:00:00.000Z';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
const FORBIDDEN_TEXT = [
  '账号服务主机地址', '保存并测试连接', '运行时来源', 'Chromium 可执行文件绝对路径',
  '实际解析路径', '启用严格模式', '可信公钥', '变更序列', 'br.lankun.xyz',
];

describe.skipIf(!UI_SMOKE)('设置页普通用户信息简化', () => {
  it('隐藏部署与路径参数，保留登录失败重试、账号状态和内核维护折叠区', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shadowedge-settings-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    let available = false;

    try {
      server = createServer((request, response) => {
        if (request.method === 'POST' && request.url === '/v1/auth/login' && available) {
          sendJson(response, 200, {
            session: {
              user: {
                id: USER_ID, email: EMAIL, displayName: 'Settings UI', status: 'active',
                emailVerifiedAt: NOW, createdAt: NOW, updatedAt: NOW,
              },
              workspace: { id: WORKSPACE_ID, ownerUserId: USER_ID, createdAt: NOW },
              deviceId: DEVICE_ID,
              accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
            accessToken: 'settings-access-token',
            refreshToken: 'settings-refresh-token',
          });
          return;
        }
        if (request.method === 'POST' && request.url === '/v1/auth/login') {
          sendJson(response, 503, {
            code: 'E_AUTH_SERVICE_UNAVAILABLE', message: '账号服务暂不可用', retryable: true,
          });
          return;
        }
        sendJson(response, 503, {
          code: 'E_AUTH_SERVICE_UNAVAILABLE', message: '同步服务暂不可用', retryable: true,
        });
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(root, 'electron-data')}`],
        cwd: root,
        env: {
          ...process.env,
          SHADOWEDGE_KEK: '77'.repeat(32),
          SHADOWEDGE_SERVER_URL: origin,
        },
      });
      const page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('heading', { name: '账号与云同步', exact: true }).waitFor();
      await page.locator('.kernel-overview').waitFor({ timeout: 30000 });

      let body = await page.locator('body').innerText();
      for (const text of FORBIDDEN_TEXT) expect(body).not.toContain(text);
      expect(body).not.toContain(appRoot);
      await expectNoHorizontalOverflow(page);

      await resizeWindow(electronApp, 1440, 900);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-settings-logged-out-1440.png') });

      const maintenance = page.locator('.advanced-maintenance');
      await expectVisible(maintenance.locator('summary'), '离线安装与版本回滚');
      await page.locator('.advanced-maintenance summary').focus();
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: '选择内核 ZIP 并安装', exact: true }).waitFor({ state: 'visible' });
      if (artifactDir) await page.locator('#browser-kernel').screenshot({ path: join(artifactDir, '02-kernel-maintenance-open.png') });
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: '选择内核 ZIP 并安装', exact: true }).waitFor({ state: 'hidden' });

      await resizeWindow(electronApp, 1080, 680);
      await expectNoHorizontalOverflow(page);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02b-settings-logged-out-1080x680.png') });
      await resizeWindow(electronApp, 1440, 900);

      const auth = page.locator('.sync-auth');
      const loginButton = auth.locator('.auth-form').getByRole('button', { name: '登录', exact: true });
      await auth.getByLabel('邮箱', { exact: true }).fill(EMAIL);
      await auth.getByLabel('密码', { exact: true }).fill(PASSWORD);
      await loginButton.click();
      await page.getByText('账号服务暂不可用', { exact: false }).waitFor({ timeout: 15000 });
      await loginButton.waitFor({ state: 'visible' });
      await expect.poll(() => loginButton.textContent(), { timeout: 15000 }).toBe('登录');

      available = true;
      await auth.getByLabel('密码', { exact: true }).fill(PASSWORD);
      expect(await loginButton.isEnabled()).toBe(true);
      await loginButton.click();
      await page.getByRole('button', { name: '退出登录', exact: true }).waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: '账号服务暂不可用', exact: true }).waitFor({ state: 'hidden', timeout: 10000 });
      body = await page.locator('body').innerText();
      for (const text of FORBIDDEN_TEXT) expect(body).not.toContain(text);
      expect(body).toContain(EMAIL);
      expect(body).toContain('尚未完成首次同步');
      expect(body).toContain('登录成功，账号状态已恢复；配置会在后台自动同步。');
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '03-settings-logged-in-1440.png') });

      await resizeWindow(electronApp, 1080, 680);
      await expectNoHorizontalOverflow(page);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '04-settings-logged-in-1080x680.png') });
      await page.locator('#browser-kernel').scrollIntoViewIfNeeded();
      if (artifactDir) await page.locator('#browser-kernel').screenshot({ path: join(artifactDir, '05-kernel-card-1080.png') });
    } finally {
      await electronApp?.close().catch(() => undefined);
      await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
      rmSync(root, { recursive: true, force: true });
    }
  }, 120000);
});

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function resizeWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => {
    const current = BrowserWindow.getAllWindows()[0];
    current?.setSize(size.width, size.height);
    current?.center();
  }, { width, height });
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(hasOverflow).toBe(false);
}

async function expectVisible(locator: ReturnType<Page['locator']>, text: string): Promise<void> {
  await locator.waitFor({ state: 'visible' });
  expect(await locator.innerText()).toContain(text);
}
