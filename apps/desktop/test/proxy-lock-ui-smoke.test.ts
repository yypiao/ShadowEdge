import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import {
  createServer,
  connect as netConnect,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { _electron, chromium, type ElectronApplication } from 'patchright';
import { createNativeTabNetworkRouter } from '@shadowedge/kernel';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const LOCKED_UI = process.env.SHADOWEDGE_EXPECT_LOCKED_PROXY_UI === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

async function listen(server: Server | HttpServer): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function portOf(server: Server | HttpServer): number {
  return (server.address() as AddressInfo).port;
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await listen(server);
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function appleScript(source: string): string {
  return execFileSync('osascript', ['-e', source], { encoding: 'utf8', timeout: 30000 });
}

function mainBrowserProcess(profileDir: string): { pid: number; command: string } {
  const output = execFileSync('ps', ['-ww', '-axo', 'pid=,command='], { encoding: 'utf8' });
  const resolvedDir = realpathSync(profileDir);
  const line = output.split('\n').find((entry) =>
    (entry.includes(`--user-data-dir=${profileDir}`)
      || entry.includes(`--user-data-dir=${resolvedDir}`))
    && !entry.includes(' --type='));
  if (!line) throw new Error('找不到测试 Chromium 主进程');
  const match = line.trim().match(/^(\d+)\s+(.+)$/);
  if (!match) throw new Error('无法解析 Chromium 主进程 PID');
  return { pid: Number(match[1]), command: match[2] };
}

describe.skipIf(!SMOKE)('Electron 代理锁定用户闭环', () => {
  it('代理环境的普通网站仍走代理，原生控件不能切到本地直连', async () => {
    if (process.platform !== 'darwin') throw new Error('该原生控件验收目前仅支持 macOS');
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-lock-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    const sockets = new Set<Socket>();
    const servers: Array<Server | HttpServer> = [];
    let electronApp: ElectronApplication | undefined;
    let connection: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
    try {
      const web = createHttpServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        response.end(`<!doctype html><title>${request.headers.host}</title><main id="result">${request.headers.host}</main>`);
      });
      servers.push(web);
      await listen(web);

      const targets: string[] = [];
      const proxyRequests: string[] = [];
      const proxy = createServer((client) => {
        sockets.add(client);
        client.once('close', () => sockets.delete(client));
        client.on('error', () => undefined);
        let input = Buffer.alloc(0);
        const onData = (chunk: Buffer): void => {
          input = Buffer.concat([input, chunk]);
          const end = input.indexOf('\r\n\r\n');
          if (end < 0) return;
          client.off('data', onData);
          const header = input.subarray(0, end).toString('latin1');
          const [method = '', target = ''] = header.split(' ');
          proxyRequests.push(`${method} ${target}`);
          if (method !== 'CONNECT') {
            const body = JSON.stringify({ status: 'success', query: '198.51.100.10' });
            client.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
            return;
          }
          targets.push(target);
          if (target === 'ip-api.com:80') {
            client.write('HTTP/1.1 200 Connection established\r\n\r\n');
            const respondHealth = (): void => {
              const body = JSON.stringify({
                status: 'success', query: '198.51.100.10', country: '英国', countryCode: 'GB',
                regionName: 'England', city: 'London', timezone: 'Europe/London',
              });
              client.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
            };
            if (input.subarray(end + 4).length) respondHealth();
            else client.once('data', respondHealth);
            return;
          }
          const upstream = netConnect(portOf(web), '127.0.0.1');
          sockets.add(upstream);
          upstream.once('close', () => sockets.delete(upstream));
          upstream.once('error', () => client.destroy());
          upstream.once('connect', () => {
            client.write('HTTP/1.1 200 Connection established\r\n\r\n');
            const remainder = input.subarray(end + 4);
            if (remainder.length) upstream.write(remainder);
            client.pipe(upstream).pipe(client);
          });
        };
        client.on('data', onData);
      });
      servers.push(proxy);
      await listen(proxy);

      const cdpPort = await availablePort();
      const wrapper = join(dir, 'chromium-test-wrapper.sh');
      writeFileSync(wrapper, `#!/bin/sh\nexec "${executablePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort} "$@"\n`);
      chmodSync(wrapper, 0o700);
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KERNEL_EXECUTABLE: wrapper,
          SHADOWEDGE_EXPECT_LOCKED_PROXY_UI: LOCKED_UI ? '1' : '0',
          SHADOWEDGE_KEK: '83'.repeat(32),
        },
      });
      const appPage = await electronApp.firstWindow();
      const captureApp = async (name: string): Promise<void> => {
        if (!artifactDir) return;
        await appPage.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: true });
      };
      await captureApp('01-electron-start');

      await appPage.getByRole('button', { name: '代理', exact: true }).click();
      await appPage.getByRole('button', { name: '新建代理', exact: true }).click();
      await appPage.getByLabel('代理名称', { exact: true }).fill('lock-ui-proxy');
      await appPage.getByLabel('代理主机', { exact: true }).fill('127.0.0.1');
      await appPage.getByLabel('代理端口', { exact: true }).fill(String(portOf(proxy)));
      await appPage.getByRole('button', { name: '创建代理', exact: true }).click();
      await appPage.getByText('lock-ui-proxy', { exact: true }).waitFor();

      await appPage.getByRole('button', { name: '环境管理', exact: true }).click();
      await appPage.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await appPage.getByPlaceholder('例如：美区亚马逊-01').fill('proxy-lock-ui');
      await appPage.getByLabel('主代理', { exact: true })
        .selectOption({ label: `lock-ui-proxy · http://127.0.0.1:${portOf(proxy)}` });
      await appPage.getByLabel('启动页面', { exact: true })
        .fill(`http://ordinary.example:${portOf(web)}/start`);
      await appPage.getByRole('button', { name: '创建环境', exact: true }).click();
      const card = appPage.locator('article').filter({ hasText: 'proxy-lock-ui' });
      await captureApp('02-after-create-click');
      if (artifactDir) {
        writeFileSync(join(artifactDir, 'after-create.txt'), await appPage.locator('body').innerText());
      }
      await card.waitFor();
      const profileId = await card.getAttribute('data-profile-id');
      expect(profileId).toBeTruthy();
      await captureApp('03-profile-created');

      await card.getByRole('button', { name: '启动', exact: true }).click();
      await card.getByText('● 运行中', { exact: true }).waitFor({ timeout: 60000 });
      await captureApp('04-profile-running');

      connection = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      const context = connection.contexts()[0]!;
      const page = context.pages().find((candidate) => candidate.url().includes('ordinary.example'))
        ?? await context.newPage();
      const failures: string[] = [];
      page.on('requestfailed', (request) => {
        failures.push(`${request.method()} ${request.url()} -> ${request.failure()?.errorText ?? 'unknown'}`);
      });
      const profileDir = join(dir, 'electron-data', 'profiles', profileId!);
      const browser = mainBrowserProcess(profileDir);
      const relevantArgs = browser.command.split(/\s+/)
        .filter((arg) => /proxy|network-policy|window-name|shadowedge-window-label|user-data-dir/i.test(arg))
        .map((arg) => arg.replace(/(--shadowedge-launch-token=).*/, '$1<redacted>'));
      if (artifactDir) {
        writeFileSync(join(artifactDir, 'launch-args.txt'), relevantArgs.join('\n'));
      }
      try {
        await page.goto(`http://ordinary.example:${portOf(web)}/lock-check`, {
          waitUntil: 'domcontentloaded', timeout: 15000,
        });
      } catch (error) {
        if (artifactDir) {
          writeFileSync(join(artifactDir, 'navigation-failure.json'), JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
            failures,
            proxyTargets: targets,
            proxyRequests,
            relevantArgs,
            pageUrl: page.url(),
            pageContent: (await page.content().catch(() => '')).slice(0, 12000),
          }, null, 2));
        }
        throw error;
      }
      try {
        await page.locator('#result').waitFor({ timeout: 10000 });
        expect(await page.locator('#result').textContent()).toContain('ordinary.example');
      } catch (error) {
        if (artifactDir) {
          writeFileSync(join(artifactDir, 'navigation-failure.json'), JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
            failures,
            proxyTargets: targets,
            proxyRequests,
            relevantArgs,
            pageUrl: page.url(),
            pageContent: (await page.content().catch(() => '')).slice(0, 12000),
          }, null, 2));
        }
        throw error;
      }
      expect(targets.some((target) => target.startsWith('ordinary.example:'))).toBe(true);
      const token = browser.command.match(/--shadowedge-launch-token=([^\s]+)/)?.[1];
      expect(token).toBeTruthy();
      if (LOCKED_UI) {
        const router = await createNativeTabNetworkRouter(page, token!);
        await expect(router.set('direct')).rejects.toMatchObject({
          code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
        });
        expect(await router.inspect()).toMatchObject({ route: 'proxy', controlVisible: true });
        await router.close();

        appleScript(`tell application "System Events"
          set p to first process whose unix id is ${browser.pid}
          set frontmost of p to true
          delay 0.5
          set elems to entire contents of window 1 of p
          repeat with e in elems
            try
              if role of e is "AXButton" and name of e is "● 主代理" then click e
            end try
          end repeat
          delay 0.5
        end tell`);
        const accessibilityText = appleScript(`tell application "System Events"
          set p to first process whose unix id is ${browser.pid}
          set output to ""
          repeat with w in windows of p
            set elems to entire contents of w
            repeat with e in elems
              try
                set output to output & (role of e as text) & ":" & (name of e as text) & linefeed
              end try
            end repeat
          end repeat
          return output
        end tell`);
        expect(accessibilityText).toContain('代理已锁定（所有公网网站）');
        expect(accessibilityText).toContain('所有公网请求均走代理，不能切换到本地网络');
        expect(accessibilityText).toContain('使用环境代理');
        expect(accessibilityText).not.toContain('跟随网站配置');
        expect(accessibilityText).not.toContain('使用本地网络');
      }

      if (artifactDir) {
        appleScript(`tell application "System Events" to set frontmost of (first process whose unix id is ${browser.pid}) to true`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        execFileSync('screencapture', ['-x', join(artifactDir, '05-native-browser.png')]);
        writeFileSync(join(artifactDir, 'verification.json'), JSON.stringify({
          profileId,
          proxyTargets: targets,
          nativeUiChecked: LOCKED_UI,
          directCdpRejected: LOCKED_UI,
        }, null, 2));
      }

      await appPage.bringToFront();
      const toastClose = appPage.locator('.toast');
      while (await toastClose.count()) await toastClose.first().click();
      await card.getByRole('button', { name: '停止', exact: true }).click();
      await card.getByText('● 空闲', { exact: true }).waitFor({ timeout: 30000 });
      await captureApp('06-profile-stopped');
    } finally {
      await connection?.close().catch(() => undefined);
      await electronApp?.close().catch(() => undefined);
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      if (process.env.SHADOWEDGE_KEEP_TEST_DATA !== '1') {
        rmSync(dir, { recursive: true, force: true });
      } else if (artifactDir) {
        writeFileSync(join(artifactDir, 'test-data-dir.txt'), dir);
      }
    }
  }, 120000);
});
