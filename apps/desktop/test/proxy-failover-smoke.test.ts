import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProfile, ProfileProxyStatus } from '@shadowedge/core';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';
import type { Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const sockets = new Set<Socket>();
const servers: Server[] = [];

function track(server: Server): Server {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return server;
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function portOf(server: Server): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务尚未监听');
  return address.port;
}

interface ControlledProxy {
  server: Server;
  targets: string[];
}

function controlledProxy(mode: 'allow' | 'deny-video', targetPort: () => number): ControlledProxy {
  const targets: string[] = [];
  const server = track(createServer((client) => {
    let input = '';
    const onData = (chunk: Buffer): void => {
      input += chunk.toString('latin1');
      if (!input.includes('\r\n\r\n')) return;
      client.off('data', onData);
      const target = input.split(' ')[1] ?? '';
      targets.push(target);
      if (mode === 'deny-video' && target.startsWith('video.test:')) {
        client.end('HTTP/1.1 503 Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = netConnect(targetPort(), '127.0.0.1');
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      upstream.once('error', () => client.destroy());
    };
    client.on('data', onData);
  }));
  return { server, targets };
}

function makeProfile(dir: string, id: string, backupProxyId: string): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id, orgId: 'local', name: id, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: id, platform: 'host', catalogVersion: CURRENT_CATALOG_VERSION }),
    proxyId: `${id}-primary`, backupProxyId, proxyFailover: { enabled: true },
    ownerId: 'local-user', sharedWith: [],
    storage: { userDataDir: join(dir, id), remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
  };
}

async function bannerText(page: Page): Promise<string> {
  return page.evaluate(() =>
    document.querySelector('[data-shadowedge-proxy-status]')?.shadowRoot?.textContent ?? '');
}

describe.skipIf(!SMOKE)('真实 Chromium 主备代理自动故障分流', () => {
  let dir: string;
  let kernel: BrowserKernel;
  let web: Server;
  let firstPrimary: ControlledProxy;
  let firstBackup: ControlledProxy;
  let secondPrimary: ControlledProxy;
  let secondBackup: ControlledProxy;
  let thirdPrimary: ControlledProxy;
  let thirdBackup: ControlledProxy;
  const events: ProfileProxyStatus[] = [];
  const exitChecks: Array<{ proxyId: string; forceRefresh?: boolean }> = [];
  let releaseThirdExit: (() => void) | undefined;
  let delayThirdExit = true;
  let stoppedThirdPrimaryPort: number | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-failover-smoke-'));
    web = track(createServer((socket) => {
      let input = '';
      let responded = false;
      socket.on('data', (chunk) => {
        input += chunk.toString('latin1');
        if (responded || !input.includes('\r\n\r\n')) return;
        responded = true;
        const host = input.match(/\r\nHost:\s*([^\r\n]+)/i)?.[1] ?? 'unknown';
        const body = `<!doctype html><title>${host}</title><main id="result">${host}</main>`;
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      });
    }));
    servers.push(web);
    await listen(web);
    firstPrimary = controlledProxy('deny-video', () => portOf(web));
    firstBackup = controlledProxy('allow', () => portOf(web));
    secondPrimary = controlledProxy('allow', () => portOf(web));
    secondBackup = controlledProxy('allow', () => portOf(web));
    thirdPrimary = controlledProxy('deny-video', () => portOf(web));
    thirdBackup = controlledProxy('allow', () => portOf(web));
    servers.push(
      firstPrimary.server, firstBackup.server, secondPrimary.server, secondBackup.server,
      thirdPrimary.server, thirdBackup.server,
    );
    await Promise.all(servers.slice(1).map(listen));

    const proxies = new Map([
      ['first-primary', firstPrimary.server], ['first-backup', firstBackup.server],
      ['second-primary', secondPrimary.server], ['second-backup', secondBackup.server],
      ['third-primary', thirdPrimary.server], ['third-backup', thirdBackup.server],
    ]);
    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (proxyId) => {
        const server = proxies.get(proxyId);
        if (!server) throw new Error(`未知测试代理 ${proxyId}`);
        return {
          protocol: 'http', host: '127.0.0.1',
          port: server === thirdPrimary.server ? stoppedThirdPrimaryPort ?? portOf(server) : portOf(server),
        };
      },
      resolveProxyExit: async (proxyId, forceRefresh) => {
        exitChecks.push({ proxyId, forceRefresh });
        if (proxyId === 'third-backup' && delayThirdExit) {
          delayThirdExit = false;
          await new Promise<void>((resolve) => { releaseThirdExit = resolve; });
        }
        return {
          proxyId, checkedAt: new Date().toISOString(), reachable: true,
          exitIp: { 'first-backup': '198.51.100.50', 'second-backup': '198.51.100.60', 'third-backup': '198.51.100.70' }[proxyId],
        };
      },
      onProxyStatus: (status) => events.push(status),
    });
  });

  afterAll(async () => {
    await kernel?.closeAll().catch(() => undefined);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) =>
      server.close(() => resolve()))));
    rmSync(dir, { recursive: true, force: true });
  });

  it('三个并行实例按主机备用，实时 IP 提示跨导航与新标签页保留且状态隔离', async () => {
    const first = makeProfile(dir, 'first', 'first-backup');
    const second = makeProfile(dir, 'second', 'second-backup');
    const third = makeProfile(dir, 'third', 'third-backup');
    await Promise.all([
      kernel.launch(first, { profileId: first.id }),
      kernel.launch(second, { profileId: second.id }),
      kernel.launch(third, { profileId: third.id }),
    ]);
    expect(exitChecks).toEqual([]);
    const firstContext = kernel.getAutomationContext(first.id);
    const secondContext = kernel.getAutomationContext(second.id);
    const thirdContext = kernel.getAutomationContext(third.id);
    const firstPage = firstContext.pages()[0] ?? await firstContext.newPage();
    const secondPage = secondContext.pages()[0] ?? await secondContext.newPage();
    const thirdPage = thirdContext.pages()[0] ?? await thirdContext.newPage();
    const target = (host: string) => `http://${host}:${portOf(web)}/`;

    await firstPage.goto(target('seller.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await secondPage.goto(target('video.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await thirdPage.goto(target('video.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await firstPage.locator('#result').textContent()).toContain('seller.test');
    expect(await secondPage.locator('#result').textContent()).toContain('video.test');
    expect(await bannerText(firstPage)).toBe('');
    expect(await bannerText(secondPage)).toBe('');
    await expect.poll(() => bannerText(thirdPage), { timeout: 5000 }).toContain('IP 确认中');
    if (!releaseThirdExit) throw new Error('备用出口实时探测尚未开始');
    releaseThirdExit();
    await expect.poll(() => bannerText(thirdPage), { timeout: 5000 }).toContain('198.51.100.70');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');

    await firstPage.goto(target('video.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await firstPage.locator('#result').textContent()).toContain('video.test');
    await expect.poll(() => bannerText(firstPage), { timeout: 5000 }).toContain('198.51.100.50');
    expect(kernel.getProxyStatus(first.id)).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(secondBackup.targets).toEqual([]);
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');
    expect(thirdPrimary.targets.filter((item) => item.startsWith('video.test:'))).toHaveLength(1);
    expect(thirdBackup.targets.filter((item) => item.startsWith('video.test:'))).toHaveLength(1);
    expect(exitChecks).toEqual(expect.arrayContaining([
      { proxyId: 'first-backup', forceRefresh: true },
      { proxyId: 'third-backup', forceRefresh: true },
    ]));
    expect(exitChecks.some((item) => item.proxyId === 'second-backup')).toBe(false);

    await firstPage.goto(target('seller.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => bannerText(firstPage), { timeout: 5000 }).toContain('备用 IP：198.51.100.50');
    const newTab = await firstContext.newPage();
    await newTab.goto(target('seller.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => bannerText(newTab), { timeout: 5000 }).toContain('备用 IP：198.51.100.50');
    expect(firstPrimary.targets.filter((target) => target.startsWith('video.test:'))).toHaveLength(1);

    await secondPage.goto(target('seller.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await bannerText(secondPage)).toBe('');
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(events.filter((event) => event.profileId === first.id).every((event) => event.profileId === 'first')).toBe(true);
    expect(events.filter((event) => event.profileId === second.id).every((event) => event.profileId === 'second')).toBe(true);
    expect(events.filter((event) => event.profileId === third.id).every((event) => event.profileId === 'third')).toBe(true);

    await kernel.close(first.id);
    expect(kernel.getProxyStatus(first.id)).toBeUndefined();
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');
    await kernel.close(second.id);
    await kernel.close(third.id);

    stoppedThirdPrimaryPort = portOf(thirdPrimary.server);
    await new Promise<void>((resolve) => thirdPrimary.server.close(() => resolve()));
    await kernel.launch(third, { profileId: third.id });
    const globalBackupPage = kernel.getAutomationContext(third.id).pages()[0]
      ?? await kernel.getAutomationContext(third.id).newPage();
    await globalBackupPage.goto(target('seller.test'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => bannerText(globalBackupPage), { timeout: 5000 }).toContain('主代理不可用，已启用备用代理');
    await expect.poll(() => bannerText(globalBackupPage), { timeout: 5000 }).toContain('198.51.100.70');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('backup');
    await kernel.close(third.id);
  }, 90000);
});
