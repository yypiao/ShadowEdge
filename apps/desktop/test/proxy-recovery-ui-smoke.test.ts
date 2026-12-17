import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { _electron, chromium, type Browser, type ElectronApplication, type Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

interface ControlledProxy {
  server: Server;
  targets: string[];
  setMode(mode: 'allow' | 'deny-video'): void;
}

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

function mainBrowserProcess(profileDir: string): { pid: number } {
  const output = execFileSync('ps', ['-ww', '-axo', 'pid=,command='], { encoding: 'utf8' });
  const resolvedDir = realpathSync(profileDir);
  const line = output.split('\n').find((entry) =>
    (entry.includes(`--user-data-dir=${profileDir}`)
      || entry.includes(`--user-data-dir=${resolvedDir}`))
    && !entry.includes(' --type='));
  if (!line) throw new Error('找不到测试 Chromium 主进程');
  const match = line.trim().match(/^(\d+)\s+/);
  if (!match) throw new Error('无法解析 Chromium 主进程 PID');
  return { pid: Number(match[1]) };
}

describe.skipIf(!SMOKE)('Electron 主机级主代理快速恢复 UI', () => {
  it('个别主机备用后回切，并展示新连接分布与原生部分备用线路', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-recovery-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    const sockets = new Set<Socket>();
    const servers: Array<Server | HttpServer> = [];
    let electronApp: ElectronApplication | undefined;
    let connection: Browser | undefined;
    let primary: ControlledProxy | undefined;
    let backup: ControlledProxy | undefined;
    try {
      const web = createHttpServer((request, response) => {
        const body = `<!doctype html><title>${request.headers.host}</title><main id="result">${request.headers.host}</main>`;
        response.writeHead(200, {
          'Content-Type': 'text/html',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        response.end(body);
      });
      servers.push(web);
      await listen(web);

      const controlledProxy = (mode: 'allow' | 'deny-video'): ControlledProxy => {
        let currentMode = mode;
        const targets: string[] = [];
        const server = createServer((client) => {
          sockets.add(client);
          client.once('close', () => sockets.delete(client));
          client.on('error', () => undefined);
          let input = Buffer.alloc(0);
          let upstream: Socket | undefined;
          const onData = (chunk: Buffer): void => {
            input = Buffer.concat([input, chunk]);
            const end = input.indexOf('\r\n\r\n');
            if (end < 0) return;
            client.off('data', onData);
            client.pause();
            const firstLine = input.subarray(0, end).toString('latin1').split('\r\n')[0] ?? '';
            const target = firstLine.split(' ')[1] ?? '';
            if (!firstLine.startsWith('CONNECT ')) {
              const body = JSON.stringify({ status: 'success', query: '198.51.100.10' });
              client.end(
                `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
              );
              return;
            }
            targets.push(target);
            if (target === 'ip-api.com:80') {
              client.write('HTTP/1.1 200 Connection established\r\n\r\n');
              client.resume();
              const respondHealth = () => {
                const body = JSON.stringify({ status: 'success', query: '198.51.100.10' });
                client.end(
                  `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
                );
              };
              const remainder = input.subarray(end + 4);
              if (remainder.length) respondHealth();
              else client.once('data', respondHealth);
              return;
            }
            if (currentMode === 'deny-video' && target.startsWith('video.tiktok.com:')) {
              client.end('HTTP/1.1 503 Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
              return;
            }
            upstream = netConnect(portOf(web), '127.0.0.1');
            sockets.add(upstream);
            upstream.once('close', () => sockets.delete(upstream!));
            upstream.once('error', () => client.destroy());
            upstream.once('connect', () => {
              client.write('HTTP/1.1 200 Connection established\r\n\r\n');
              const remainder = input.subarray(end + 4);
              client.on('data', forward);
              upstream?.pipe(client);
              client.resume();
              if (remainder.length) forward(remainder);
            });
          };
          const forward = (chunk: Buffer): void => {
            upstream?.write(chunk);
          };
          client.on('data', onData);
        });
        servers.push(server);
        return {
          server,
          targets,
          setMode: (next) => {
            currentMode = next;
          },
        };
      };
      primary = controlledProxy('deny-video');
      backup = controlledProxy('allow');
      await Promise.all([listen(primary.server), listen(backup.server)]);

      const cdpPort = await availablePort();
      const kernelWrapper = join(dir, 'chromium-test-wrapper.sh');
      writeFileSync(
        kernelWrapper,
        `#!/bin/sh\nexec "${executablePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort} "$@"\n`,
      );
      chmodSync(kernelWrapper, 0o700);
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KERNEL_EXECUTABLE: kernelWrapper,
          SHADOWEDGE_KEK: '83'.repeat(32),
        },
      });
      const appPage = await electronApp.firstWindow();
      const capture = async (name: string, page: Page = appPage) => {
        if (page === appPage) {
          const toasts = appPage.locator('.toast');
          while (await toasts.count()) await toasts.first().click();
        }
        if (artifactDir)
          await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: true });
      };
      await capture('00-electron-workspace');

      const createProxy = async (label: string, port: number) => {
        await appPage.getByRole('button', { name: '代理', exact: true }).click();
        await appPage.getByRole('button', { name: '新建代理', exact: true }).click();
        await appPage.getByLabel('代理名称', { exact: true }).fill(label);
        await appPage.getByLabel('代理主机', { exact: true }).fill('127.0.0.1');
        await appPage.getByLabel('代理端口', { exact: true }).fill(String(port));
        await appPage.getByRole('button', { name: '创建代理', exact: true }).click();
        await appPage.getByText(label, { exact: true }).waitFor();
      };
      await createProxy('recovery-primary', portOf(primary.server));
      await createProxy('recovery-backup', portOf(backup.server));

      await appPage.getByRole('button', { name: '环境管理', exact: true }).click();
      await appPage.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await appPage.getByPlaceholder('例如：美区亚马逊-01').fill('proxy-recovery-ui');
      await appPage
        .getByLabel('主代理', { exact: true })
        .selectOption({ label: `recovery-primary · http://127.0.0.1:${portOf(primary.server)}` });
      await appPage
        .getByLabel('备用代理', { exact: true })
        .selectOption({ label: `recovery-backup · http://127.0.0.1:${portOf(backup.server)}` });
      await appPage
        .getByLabel('启动页面', { exact: true })
        .fill(`http://127.0.0.1:${portOf(web)}/`);
      await appPage.getByRole('button', { name: '创建环境', exact: true }).click();
      const card = appPage.locator('article').filter({ hasText: 'proxy-recovery-ui' });
      await card.waitFor();
      const profileId = await card.getAttribute('data-profile-id');
      expect(profileId).toBeTruthy();
      const routeText = async () => {
        const route = card.locator('.proxy-route-notice');
        return (await route.count()) > 0 ? ((await route.textContent())?.trim() ?? '') : '';
      };

      await card.getByRole('button', { name: '启动', exact: true }).click();
      await card.getByText('● 运行中', { exact: true }).waitFor({ timeout: 60000 });
      connection = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      const context = connection.contexts()[0]!;
      const target = (host: string, path = '/') => `http://${host}:${portOf(web)}${path}`;
      const browserPage = context.pages()[0] ?? (await context.newPage());
      await browserPage.goto(target('seller.tiktok.com'), {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      expect(await browserPage.locator('#result').textContent()).toContain('seller.tiktok.com');
      expect(await routeText()).toBe('');
      await capture('01-primary-normal');

      await browserPage.goto(target('video.tiktok.com'), {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      expect(await browserPage.locator('#result').textContent()).toContain('video.tiktok.com');
      await expect.poll(routeText, { timeout: 15000 }).toContain('部分资源使用备用代理');
      await card.getByText('主代理优先', { exact: false }).waitFor();
      expect(await card.textContent()).toContain('连续 3 次成功后自动切回');
      expect(primary.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(
        1,
      );
      expect(backup.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(1);
      await appPage.bringToFront();
      const connectionStats = card.locator('.proxy-connection-stats');
      await connectionStats.waitFor();
      expect(await connectionStats.getAttribute('title')).toContain('不代表请求数');
      await expect.poll(() => connectionStats.textContent()).toMatch(/主 \d+/);
      await expect.poll(() => connectionStats.textContent()).toMatch(/备 \d+/);
      await capture('02-single-host-backup');

      if (process.platform === 'darwin') {
        const profileDir = join(dir, 'electron-data', 'profiles', profileId!);
        const browser = mainBrowserProcess(profileDir);
        if (artifactDir) {
          writeFileSync(join(artifactDir, 'native-browser-process.txt'), JSON.stringify({
            pid: browser.pid,
            profileDir,
          }, null, 2));
        }
        appleScript(`tell application "System Events"
          set p to first process whose unix id is ${browser.pid}
          tell p
            set frontmost to true
            delay 0.5
            set elems to entire contents of window 1
            repeat with e in elems
              try
                if role of e is "AXButton" and name of e is "● 部分备用" then click e
              end try
            end repeat
            delay 0.8
          end tell
        end tell`);
        const accessibilityText = appleScript(`tell application "System Events"
          set p to first process whose unix id is ${browser.pid}
          tell p
            set output to "PROCESS:" & (unix id as text) & ":" & (name as text) & linefeed
            repeat with w in windows
              set output to output & "WINDOW:" & (name of w as text) & linefeed
              set elems to entire contents of w
              repeat with e in elems
                try
                  set output to output & (role of e as text) & ":" & (name of e as text) & linefeed
                end try
              end repeat
            end repeat
          end tell
          return output
        end tell`);
        if (artifactDir) {
          writeFileSync(join(artifactDir, 'native-accessibility.txt'), accessibilityText);
          execFileSync('screencapture', ['-x', join(artifactDir, '02b-partial-native.png')]);
        }
        expect(accessibilityText).toContain('当前线路：按域名自动主备（部分域名走备用）');
        expect(accessibilityText).toContain('出口 IP：随当前域名的线路变化');
        expect(accessibilityText).toContain('主代理：recovery-primary');
        expect(accessibilityText).toContain('备用代理：recovery-backup');
        expect(accessibilityText).toContain('部分域名正在使用备用代理');
        expect(accessibilityText).toContain('所有公网请求均走代理');
        expect(accessibilityText).not.toContain('当前线路：主代理 ·');
        appleScript(`tell application "System Events"
          tell (first process whose unix id is ${browser.pid}) to key code 53
        end tell`);
      }

      await browserPage.bringToFront();
      await capture('03-backup-page', browserPage);

      const fetchOnce = async (label: string) => {
        const result = await browserPage.evaluate(
          async (url) => {
            const response = await fetch(url, { cache: 'no-store' });
            return { status: response.status, body: await response.text() };
          },
          target('video.tiktok.com', `/probe?label=${label}`),
        );
        expect(result.status).toBe(200);
        expect(result.body).toContain('video.tiktok.com');
      };
      primary.setMode('allow');
      await new Promise((resolve) => setTimeout(resolve, 2100));
      await fetchOnce('first-success');
      expect(await routeText()).toContain('部分资源使用备用代理');
      await fetchOnce('second-success');
      expect(await routeText()).toContain('部分资源使用备用代理');
      await appPage.bringToFront();
      await capture('04-two-successes-still-backup');

      primary.setMode('deny-video');
      await fetchOnce('failure-resets-count');
      expect(await routeText()).toContain('部分资源使用备用代理');
      primary.setMode('allow');
      await new Promise((resolve) => setTimeout(resolve, 2100));
      await fetchOnce('reset-first-success');
      expect(await routeText()).toContain('部分资源使用备用代理');
      await fetchOnce('reset-second-success');
      expect(await routeText()).toContain('部分资源使用备用代理');
      await fetchOnce('reset-third-success');
      await expect.poll(routeText).toBe('');
      const restoredRouteText = await routeText();
      expect(primary.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(
        7,
      );
      expect(backup.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(2);
      expect(primary.targets.some((item) => item.startsWith('seller.tiktok.com:'))).toBe(true);
      expect(backup.targets.some((item) => item.startsWith('seller.tiktok.com:'))).toBe(false);
      await appPage.bringToFront();
      await capture('05-third-success-restored');
      await browserPage.bringToFront();
      await browserPage.goto(target('video.tiktok.com', '/after-recovery'), {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      await capture('06-restored-page', browserPage);

      for (let index = 0; index < 24; index += 1) {
        const status = await browserPage.evaluate(async (url) => {
          const response = await fetch(url, { cache: 'no-store' });
          return response.status;
        }, target('video.tiktok.com', `/connection-stats=${index}`));
        expect(status).toBe(200);
      }
      await appPage.bringToFront();
      await expect.poll(() => connectionStats.textContent(), { timeout: 15000 }).toContain('%');
      const distributionText = await connectionStats.textContent();
      expect(distributionText).toMatch(/主 \d+%/);
      expect(distributionText).toMatch(/备 \d+%/);
      expect(distributionText).toMatch(/主 \d+ · 备 \d+/);
      await capture('07-connection-percentages');

      if (artifactDir) {
        writeFileSync(
          join(artifactDir, 'verification.json'),
          JSON.stringify(
            {
              profileId,
              finalRouteText: restoredRouteText,
              connectionStatsText: await connectionStats.textContent(),
              primaryTargets: primary.targets,
              backupTargets: backup.targets,
              assertions: [
                'other-host-stays-primary',
                'two-successes-stay-backup',
                'failure-resets-count',
                'third-success-restores-primary',
                'connection-counts-and-percentages',
                'native-partial-route-presentation',
              ],
            },
            null,
            2,
          ),
        );
      }
      await connection.close().catch(() => undefined);
      connection = undefined;
      await appPage.bringToFront();
      await card.getByRole('button', { name: '停止', exact: true }).click();
      await card.getByText('● 空闲', { exact: true }).waitFor({ timeout: 30000 });
      expect(await connectionStats.count()).toBe(0);
      await capture('08-profile-stopped');
    } finally {
      await connection?.close().catch(() => undefined);
      await electronApp?.close().catch(() => undefined);
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await Promise.all(
        servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      if (process.env.SHADOWEDGE_KEEP_TEST_DATA !== '1') {
        rmSync(dir, { recursive: true, force: true });
      } else if (artifactDir) {
        writeFileSync(join(artifactDir, 'test-data-dir.txt'), dir);
      }
    }
  }, 120000);
});
