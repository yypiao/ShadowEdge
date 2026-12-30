import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_CLOUD_CONSOLE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const webDistDir =
  process.env.SHADOWEDGE_WEB_DIST ??
  fileURLToPath(new URL('../../../../eco-code/lankun/apps/lankun/web/dist', import.meta.url));

const NOW = '2026-12-23T06:00:00.000Z';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';

function mimeType(filePath: string): string {
  switch (extname(filePath)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    default:
      return 'application/octet-stream';
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown, origin?: string): void {
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Owner-Type, X-Owner-ID');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

describe.skipIf(!UI_SMOKE)('极薄 Electron 壳 + 全云端 Web 控制台闭环验收', () => {
  it('完成登录错误重试、LocalBridge 握手、新建云端隔离设备、检查器抽屉、⌘K 指挥框与昼夜主题切换', async () => {
    expect(existsSync(join(webDistDir, 'index.html'))).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'shadowedge-cloud-console-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });

    let electronApp: ElectronApplication | undefined;
    let webServer: ReturnType<typeof createServer> | undefined;
    let apiServer: ReturnType<typeof createServer> | undefined;

    const cloudProfiles: Array<Record<string, unknown>> = [];
    const cloudProxies: Array<Record<string, unknown>> = [
      {
        id: '44444444-4444-4444-8444-444444444441',
        ownerType: 'personal',
        ownerId: WORKSPACE_ID,
        label: '伦敦住宅静态出口',
        protocol: 'socks5',
        host: '185.199.108.153',
        port: 10808,
        hasSecret: true,
        source: 'managed',
        secretVisible: false,
        provider: 'manual',
        tags: ['uk'],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];
    const auditEvents: Array<Record<string, unknown>> = [
      {
        id: '55555555-5555-4555-8555-555555555551',
        ownerType: 'personal',
        ownerId: WORKSPACE_ID,
        actorDisplayName: '钧界运营',
        action: 'auth:login',
        targetType: 'session',
        detail: '云端工作空间接入成功',
        prevHash: '0'.repeat(64),
        eventHash: '9f42e1a0b3c4d5e6'.padEnd(64, 'a'),
        createdAt: NOW,
      },
    ];
    let loginAttempts = 0;

    try {
      webServer = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const target = pathname === '/' ? '/index.html' : pathname;
        const filePath = normalize(join(webDistDir, target));
        if (!filePath.startsWith(webDistDir + sep) && filePath !== webDistDir) {
          res.writeHead(403);
          res.end('forbidden');
          return;
        }
        const resolved = existsSync(filePath) ? filePath : join(webDistDir, 'index.html');
        res.writeHead(200, { 'Content-Type': mimeType(resolved) });
        res.end(readFileSync(resolved));
      });
      await new Promise<void>((resolve) => webServer!.listen(0, '127.0.0.1', resolve));
      const webOrigin = `http://127.0.0.1:${(webServer.address() as AddressInfo).port}`;

      apiServer = createServer(async (req, res) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          if (origin) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Owner-Type, X-Owner-ID');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
          }
          res.writeHead(204);
          res.end();
          return;
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const path = url.pathname;

        if (req.method === 'POST' && path === '/v1/auth/login') {
          loginAttempts += 1;
          if (loginAttempts === 1) {
            sendJson(res, 401, { code: 'E_INVALID_CREDENTIALS', message: '演示：首次密码错误提示校验' }, origin);
            return;
          }
          sendJson(
            res,
            200,
            {
              session: {
                user: { id: USER_ID, email: 'ops@juejie.cloud', displayName: '钧界运营', emailVerified: true },
                workspace: { id: WORKSPACE_ID },
                deviceId: DEVICE_ID,
                accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              },
              accessToken: 'cloud-access-token',
              refreshToken: 'cloud-refresh-token',
            },
            origin,
          );
          return;
        }
        if (req.method === 'GET' && path === '/v1/profiles') {
          sendJson(res, 200, cloudProfiles, origin);
          return;
        }
        if (req.method === 'POST' && path === '/v1/profiles') {
          const body = await readJsonBody(req);
          const created = {
            id: '66666666-6666-4666-8666-666666666661',
            ownerType: 'personal',
            ownerId: WORKSPACE_ID,
            name: body.name,
            platformTag: body.platformTag ?? 'tiktok',
            tags: [],
            favorite: false,
            displayOrder: cloudProfiles.length + 1,
            kernel: 'chromium-patched',
            kernelVersion: '156.0.8078.91',
            fingerprint: body.fingerprint,
            startupUrls: body.startupUrls ?? [],
            proxyId: body.proxyId,
            proxyUpstreamIds: [],
            backupProxyUpstreamIds: [],
            proxyResourceRoutes: [],
            revision: 1,
            billingStatus: 'active',
            createdAt: NOW,
            updatedAt: NOW,
          };
          cloudProfiles.push(created);
          auditEvents.unshift({
            id: '55555555-5555-4555-8555-555555555552',
            ownerType: 'personal',
            ownerId: WORKSPACE_ID,
            actorDisplayName: '钧界运营',
            action: 'profile:create',
            targetType: 'profile',
            detail: `创建店铺环境「${String(body.name)}」`,
            prevHash: '9f42e1a0b3c4d5e6'.padEnd(64, 'a'),
            eventHash: '7a11c9e2f4b80123'.padEnd(64, 'b'),
            createdAt: NOW,
          });
          sendJson(res, 201, created, origin);
          return;
        }
        if (req.method === 'GET' && path.endsWith('/states')) {
          sendJson(res, 200, [
            {
              profileId: '66666666-6666-4666-8666-666666666661',
              generation: 2,
              deviceId: DEVICE_ID,
              deviceName: 'MacBook Pro M3',
              reason: 'close',
              cookieCount: 84,
              originCount: 12,
              opfsFileCount: 3,
              openTabCount: 2,
              plaintextBytes: 42100,
              capturedAt: NOW,
            },
            {
              profileId: '66666666-6666-4666-8666-666666666661',
              generation: 1,
              deviceId: DEVICE_ID,
              deviceName: 'MacBook Pro M3',
              reason: 'close',
              cookieCount: 62,
              originCount: 9,
              opfsFileCount: 1,
              openTabCount: 1,
              plaintextBytes: 31800,
              capturedAt: NOW,
            },
          ], origin);
          return;
        }
        if (req.method === 'POST' && path.endsWith('/health-check-ticket')) {
          const profileId = path.split('/')[3];
          sendJson(
            res,
            200,
            {
              profileId,
              checkTicket: `chk-${profileId}`,
              expiresAt: NOW,
            },
            origin,
          );
          return;
        }
        if (req.method === 'POST' && path === '/v1/runtime/profile-health-bundle') {
          const body = await readJsonBody(req);
          const ticket = String(body.checkTicket ?? '');
          const profileId = ticket.replace(/^chk-/, '');
          const profile = cloudProfiles.find((p) => p.id === profileId) ?? cloudProfiles[0];
          const resolvedProxies: Record<string, unknown> = {};
          for (const px of cloudProxies) {
            resolvedProxies[String(px.id)] = {
              id: px.id,
              label: px.label,
              protocol: px.protocol,
              host: px.host,
              port: px.port,
              provider: px.provider,
              source: px.source,
            };
          }
          sendJson(res, 200, { profile, resolvedProxies }, origin);
          return;
        }
        if (req.method === 'PATCH' && path.startsWith('/v1/profiles/')) {
          const body = await readJsonBody(req);
          const idx = cloudProfiles.findIndex((p) => p.id === path.split('/').pop());
          if (idx >= 0) {
            cloudProfiles[idx] = { ...cloudProfiles[idx], ...body, revision: 2 };
            sendJson(res, 200, cloudProfiles[idx], origin);
            return;
          }
        }
        if (req.method === 'GET' && path === '/v1/profile-groups') {
          sendJson(res, 200, [], origin);
          return;
        }
        if (req.method === 'GET' && path === '/v1/proxies') {
          sendJson(res, 200, cloudProxies, origin);
          return;
        }
        if (req.method === 'GET' && path === '/v1/accounts') {
          sendJson(res, 200, [], origin);
          return;
        }
        if (req.method === 'GET' && path === '/v1/rpa/workflows') {
          sendJson(res, 200, [], origin);
          return;
        }
        if (req.method === 'GET' && path === '/v1/leases') {
          sendJson(res, 200, [], origin);
          return;
        }
        if (req.method === 'GET' && path === '/v1/audit/events') {
          sendJson(res, 200, auditEvents, origin);
          return;
        }
        if (req.method === 'GET' && path === '/v1/organizations/current') {
          sendJson(res, 200, { status: 'none' }, origin);
          return;
        }
        sendJson(res, 204, {}, origin);
      });
      await new Promise<void>((resolve) => apiServer!.listen(0, '127.0.0.1', resolve));
      const apiOrigin = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(root, 'electron-data')}`],
        cwd: root,
        env: {
          ...process.env,
          SHADOWEDGE_KEK: '77'.repeat(32),
          SHADOWEDGE_CONSOLE_URL: `${webOrigin}/?apiBaseUrl=${encodeURIComponent(apiOrigin)}`,
        },
      });

      const page = await electronApp.firstWindow();
      await page.setViewportSize({ width: 1440, height: 900 });

      // 1. 验证密钥舱门登录页与真实 LocalBridge 握手
      await page.getByRole('heading', { name: '登录 铜葫芦 Tonghulu' }).waitFor({ timeout: 20000 });
      await page.getByText('铜葫芦本地引擎 · 桌面端 v1.0.0').waitFor({ timeout: 10000 });
      await page.getByPlaceholder('ops@company.com').fill('ops@juejie.cloud');
      await page.getByPlaceholder('请输入登录密码').fill('wrong-password');
      await page.getByRole('button', { name: '验证身份并进入铜葫芦指挥台' }).click();
      await page.getByRole('alert').getByText('演示：首次密码错误提示校验').waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-airlock-login-error-dark.png') });

      // 2. 重试登录成功，验证空态与购买设备向导
      await page.getByRole('button', { name: '验证身份并进入铜葫芦指挥台' }).click();
      await page.getByRole('heading', { name: '设备管理' }).waitFor({ timeout: 15000 });
      await page.getByText('尚未匹配到铜葫芦隔离设备').waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-command-deck-empty-dark.png') });

      await page.getByRole('button', { name: '＋ 购买设备' }).click();
      await page.getByRole('heading', { name: '购买平台托管设备' }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02b-purchase-device-modal-dark.png') });
      await page.getByRole('button', { name: '已有自有代理？按此地区创建「自定义设备」' }).click();

      // 3. 创建自定义设备（含 L1/L2 双层代理编辑器）并验证卡片渲染
      await page.getByPlaceholder('例如：英国 POP 主店').fill('英国 POP 主店');
      await page.getByRole('button', { name: '创建自定义设备', exact: true }).click();
      await page.getByText('英国 POP 主店', { exact: true }).waitFor({ timeout: 10000 });
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '03-profiles-card-dark.png') });

      // 3b. 验证「一键检测」完整闭环（通过真实 LocalBridge 执行设备体检，并验证汇总条、告警筛选与单设备状态）
      await page.getByRole('button', { name: '一键检测' }).click();
      await page.getByText(/一键检测完成（共 1 台）/).waitFor({ timeout: 20000 });
      await page.getByRole('button', { name: '重测' }).waitFor({ timeout: 5000 });
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '03b-profiles-health-check-dark.png') });

      // 4. 点击设备卡片打开居中设备详情弹窗，验证双层链路原地编辑、体检报告、基础配置 Tab、DNA、登录态时间轴并用 Esc 关闭
      await page.getByText('英国 POP 主店', { exact: true }).click();
      await page.getByText('双层多跳代理拓扑（L1 主链 / L2 备链）').waitFor();
      await page.getByText('设备综合体检报告').waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '04a-inspector-dual-route-dark.png') });
      await page.getByRole('button', { name: '编辑链路' }).click();
      await page.getByRole('button', { name: '保存链路' }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '04b-inline-route-editor-dark.png') });
      await page.getByRole('button', { name: '取消' }).click();
      await page.getByRole('button', { name: '基础配置' }).click();
      await page.getByRole('button', { name: '保存基础配置' }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '04c-inspector-config-tab-dark.png') });
      await page.getByRole('button', { name: '指纹 DNA' }).click();
      await page.getByText('DETERMINISTIC').waitFor();
      await page.getByRole('button', { name: '登录态时间轴' }).click();
      await page.getByText('v2 · 关窗自动快照').waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '04-inspector-drawer-states-dark.png') });
      await page.keyboard.press('Escape');
      await page.getByText('v2 · 关窗自动快照').waitFor({ state: 'hidden' });

      // 5. 按 Ctrl+K / Meta+K 唤起全局极速指挥框，截图后 Esc 关闭
      await page.getByText('搜索设备、代理、时区或执行指令…').click();
      await page.getByPlaceholder('输入设备名、代理、时区、或 > 执行全局命令…').waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '05-command-palette-dark.png') });
      await page.keyboard.press('Escape');

      // 6. 一键切换至精密浅色主题（Daylight Precision）+ 切换战术表格与代理管理页
      await page.getByRole('button', { name: '切换暗黑或浅色主题' }).click();
      await page.getByRole('button', { name: '战术表格' }).click();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '06-profiles-table-daylight.png') });

      await page.getByRole('button', { name: /代理管理/ }).click();
      await page.getByRole('heading', { name: '代理管理' }).waitFor();
      await page.getByText('伦敦住宅静态出口').waitFor();
      await page.getByText('平台托管', { exact: true }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '07-proxies-daylight.png') });

      // 校验无水平溢出
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);
    } finally {
      await electronApp?.close().catch(() => undefined);
      await new Promise<void>((resolve) => (webServer ? webServer.close(() => resolve()) : resolve()));
      await new Promise<void>((resolve) => (apiServer ? apiServer.close(() => resolve()) : resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
