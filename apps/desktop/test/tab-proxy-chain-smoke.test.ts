import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';
import type { Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

interface ControlledProxy {
  server: NetServer;
  targets: string[];
  requests: Array<{ target: string; path: string }>;
}

function listen(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function portOf(server: HttpServer | NetServer): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务尚未监听');
  return address.port;
}

function closeServer(server: NetServer): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function controlledProxy(targetPort: () => number, sockets: Set<Socket>): ControlledProxy {
  const targets: string[] = [];
  const requests: Array<{ target: string; path: string }> = [];
  const server = createNetServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    let input = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const header = input.subarray(0, end).toString('latin1');
      const [method, target] = header.split(' ');
      if (method !== 'CONNECT' || !target) {
        client.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
        return;
      }
      targets.push(target);
      const upstream = netConnect(targetPort(), '127.0.0.1');
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        let requestBuffer = Buffer.alloc(0);
        const inspectRequest = (chunk: Buffer): void => {
          requestBuffer = Buffer.concat([requestBuffer, chunk]);
          let headerEnd = requestBuffer.indexOf('\r\n\r\n');
          while (headerEnd >= 0) {
            const requestLine = requestBuffer.subarray(0, headerEnd)
              .toString('latin1').split('\r\n')[0] ?? '';
            const [method, path] = requestLine.split(' ');
            if (method && path) requests.push({ target, path: requestLine });
            requestBuffer = requestBuffer.subarray(headerEnd + 4);
            headerEnd = requestBuffer.indexOf('\r\n\r\n');
          }
          // WebSocket frames follow the handshake and are not HTTP headers.
          if (requestBuffer.length > 65536 && headerEnd < 0) requestBuffer = Buffer.alloc(0);
        };
        client.on('data', inspectRequest);
        const remainder = input.subarray(end + 4);
        if (remainder.length) {
          inspectRequest(remainder);
          upstream.write(remainder);
        }
        client.pipe(upstream).pipe(client);
      });
      upstream.once('error', () => client.destroy());
    };
    client.on('data', onData);
    client.on('error', () => client.destroy());
  });
  return { server, targets, requests };
}

function makeProfile(dir: string): BrowserProfile {
  const now = new Date().toISOString();
  const id = 'tab-chain';
  return {
    id,
    orgId: 'local',
    name: id,
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({
      seed: 'tab-proxy-chain-smoke', platform: 'host', catalogVersion: CURRENT_CATALOG_VERSION,
    }),
    proxyId: 'primary',
    backupProxyId: 'backup',
    proxyFailover: { enabled: true },
    ownerId: 'local-user',
    sharedWith: [],
    storage: { userDataDir: join(dir, id) },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

async function openWebSocket(page: Page, host: string, webPort: number): Promise<void> {
  await page.evaluate(async ({ socketUrl }) => {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(socketUrl);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error('WebSocket timeout'));
      }, 10000);
      socket.onmessage = () => {
        clearTimeout(timer);
        socket.close();
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        socket.close();
        reject(new Error('WebSocket failed'));
      };
    });
  }, { socketUrl: `ws://${host}:${webPort}/socket` });
}

async function runDedicatedWorker(page: Page, webPort: number): Promise<void> {
  await page.evaluate(async ({ port }) => {
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker('/chain-worker.js');
      const timer = setTimeout(() => {
        worker.terminate();
        reject(new Error('Worker timeout'));
      }, 10000);
      worker.onmessage = (event: MessageEvent<string>) => {
        clearTimeout(timer);
        worker.terminate();
        if (event.data !== 'worker-ok') reject(new Error('Worker response mismatch'));
        else resolve();
      };
      worker.onerror = () => {
        clearTimeout(timer);
        worker.terminate();
        reject(new Error('Worker failed'));
      };
      worker.postMessage({ port });
    });
  }, { port: webPort });
}

describe.skipIf(!SMOKE)('真实 Chromium 逐 Tab 锁定主备代理链', () => {
  let dir: string;
  let kernel: BrowserKernel;
  let web: HttpServer;
  let primary: ControlledProxy;
  let backup: ControlledProxy;
  let profile: BrowserProfile;
  const sockets = new Set<Socket>();

  const url = (host: string, path: string): string =>
    `http://${host}:${portOf(web)}${path}`;
  const count = (proxy: ControlledProxy, host: string): number =>
    proxy.targets.filter((target) => target.startsWith(`${host}:`)).length;
  const sawPath = (proxy: ControlledProxy, path: string): boolean =>
    proxy.requests.some((request) => request.path.includes(path));

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-tab-chain-'));
    web = createHttpServer((request, response) => {
      const host = request.headers.host?.split(':')[0] ?? 'unknown';
      if (request.url?.startsWith('/chain-worker.js')) {
        response.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        response.end(`self.onmessage = async () => {
          const result = await fetch('http://worker-fetch.example:${portOf(web)}/worker-data');
          self.postMessage(await result.text());
        };`);
        return;
      }
      if (request.url?.startsWith('/worker-data')) {
        response.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        response.end('worker-ok');
        return;
      }
      const closeConnection = request.url?.startsWith('/worker-owner') ?? false;
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...(closeConnection ? { Connection: 'close' } : {}),
      });
      response.end(`<!doctype html><title>${host}</title><main>${host}</main>`);
    });
    web.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    web.on('upgrade', (request, socket) => {
      const key = request.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(Buffer.concat([
        Buffer.from(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
          'latin1',
        ),
        Buffer.from([0x81, 0x02, 0x6f, 0x6b]),
      ]));
    });
    await listen(web);
    primary = controlledProxy(() => portOf(web), sockets);
    backup = controlledProxy(() => portOf(web), sockets);
    await Promise.all([listen(primary.server), listen(backup.server)]);

    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (_profileId, proxyId) => ({
        protocol: 'http',
        host: '127.0.0.1',
        port: proxyId === 'primary' ? portOf(primary.server) : portOf(backup.server),
        label: proxyId === 'primary' ? '主链测试' : '备链测试',
      }),
    });
    profile = makeProfile(dir);
    const mappedHosts = [
      'chain.example', 'locked-fail.example',
      'ws-primary.example', 'ws-backup.example',
      'worker-owner.example', 'worker-fetch.example',
    ];
    const hostRules = mappedHosts.map((host) => `MAP ${host} 127.0.0.1`).join(',');
    await kernel.launch(profile, {
      profileId: profile.id,
      extraArgs: [
        `--host-resolver-rules=${hostRules}`,
        '--proxy-bypass-list=<-loopback>',
        '--disable-features=LocalNetworkAccessChecks',
      ],
    });
  }, 90000);

  afterAll(async () => {
    await kernel?.closeAll().catch(() => undefined);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (web) await new Promise<void>((resolve) => web.close(() => resolve()));
    await closeServer(primary.server);
    await closeServer(backup.server);
    rmSync(dir, { recursive: true, force: true });
  });

  it('同域 Tab 分别走主备链，切换后新请求不串线且锁定失败不回退', async () => {
    const context = kernel.getAutomationContext(profile.id);
    const primaryPage = await context.newPage();
    const backupPage = await context.newPage();

    expect(await kernel.inspectTabNetworkRouting(profile.id, primaryPage)).toMatchObject({
      mode: 'auto',
    });
    await kernel.setTabProxyMode(profile.id, primaryPage, 'primary');
    await kernel.setTabProxyMode(profile.id, backupPage, 'backup');
    await primaryPage.goto(url('chain.example', '/primary-1'), { waitUntil: 'domcontentloaded' });
    expect(count(primary, 'chain.example')).toBeGreaterThan(0);
    expect(count(backup, 'chain.example')).toBe(0);

    await backupPage.goto(url('chain.example', '/backup-1'), { waitUntil: 'domcontentloaded' });
    expect(count(backup, 'chain.example')).toBeGreaterThan(0);
    expect(await kernel.inspectTabNetworkRouting(profile.id, primaryPage)).toMatchObject({
      mode: 'primary', route: 'proxy',
    });
    expect(await kernel.inspectTabNetworkRouting(profile.id, backupPage)).toMatchObject({
      mode: 'backup', route: 'proxy',
    });

    await kernel.setTabProxyMode(profile.id, primaryPage, 'backup');
    await kernel.setTabProxyMode(profile.id, backupPage, 'primary');
    await primaryPage.goto(url('chain.example', '/swap-to-backup'), { waitUntil: 'domcontentloaded' });
    await backupPage.goto(url('chain.example', '/swap-to-primary'), { waitUntil: 'domcontentloaded' });
    expect(sawPath(backup, '/swap-to-backup')).toBe(true);
    expect(sawPath(primary, '/swap-to-primary')).toBe(true);
    expect(sawPath(primary, '/swap-to-backup')).toBe(false);
    expect(sawPath(backup, '/swap-to-primary')).toBe(false);

    const autoBefore = count(primary, 'chain.example');
    await kernel.setTabProxyMode(profile.id, primaryPage, 'auto');
    await primaryPage.goto(url('chain.example', '/back-to-auto'), {
      waitUntil: 'domcontentloaded',
    });
    expect(count(primary, 'chain.example')).toBeGreaterThan(autoBefore);
    expect(await kernel.inspectTabNetworkRouting(profile.id, primaryPage)).toMatchObject({
      mode: 'auto', route: 'proxy',
    });

    const wsPrimaryBefore = count(primary, 'ws-primary.example');
    const wsBackupBefore = count(backup, 'ws-backup.example');
    await kernel.setTabProxyMode(profile.id, primaryPage, 'primary');
    await kernel.setTabProxyMode(profile.id, backupPage, 'backup');
    await openWebSocket(primaryPage, 'ws-primary.example', portOf(web));
    await openWebSocket(backupPage, 'ws-backup.example', portOf(web));
    expect(count(primary, 'ws-primary.example')).toBeGreaterThan(wsPrimaryBefore);
    expect(count(backup, 'ws-backup.example')).toBeGreaterThan(wsBackupBefore);

    await backupPage.goto(url('worker-owner.example', '/worker-owner'), {
      waitUntil: 'domcontentloaded',
    });
    const workerOwnerPrimaryBefore = count(primary, 'worker-owner.example');
    const workerOwnerBackupBefore = count(backup, 'worker-owner.example');
    await runDedicatedWorker(backupPage, portOf(web));
    expect(count(backup, 'worker-owner.example')).toBeGreaterThan(workerOwnerBackupBefore);
    expect(count(primary, 'worker-owner.example')).toBe(workerOwnerPrimaryBefore);
    expect(count(backup, 'worker-fetch.example')).toBeGreaterThan(0);
    expect(count(primary, 'worker-fetch.example')).toBe(0);

    await closeServer(backup.server);
    const primaryFailoverBefore = count(primary, 'locked-fail.example');
    // Chromium may commit an error page, in which case goto() resolves rather
    // than rejects. The safety assertion is that the request never reaches
    // primary, the automatic relay, or the local network.
    await backupPage.goto(url('locked-fail.example', '/must-not-failover'), {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    }).catch(() => undefined);
    expect(sawPath(primary, '/must-not-failover')).toBe(false);
    expect(count(primary, 'locked-fail.example')).toBe(primaryFailoverBefore);
    await backupPage.waitForTimeout(500);
    expect(kernel.getProxyStatus(profile.id)?.routes.some(
      (route) => route.host === 'locked-fail.example',
    )).toBe(false);

    await backupPage.goto(url('127.0.0.1', '/local-still-direct'), {
      waitUntil: 'domcontentloaded',
    });
    expect(await backupPage.locator('main').textContent()).toBe('127.0.0.1');
  }, 90000);
});
