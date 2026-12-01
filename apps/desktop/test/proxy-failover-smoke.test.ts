import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_BACKUP_PROXY_ID, type BrowserProfile, type ProfileProxyStatus, type ProxyResourceRoute } from '@shadowedge/core';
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
  setMode(mode: 'allow' | 'deny-video'): void;
}

function controlledProxy(mode: 'allow' | 'deny-video', targetPort: () => number): ControlledProxy {
  let currentMode = mode;
  const targets: string[] = [];
  const server = track(createServer((client) => {
    client.on('error', () => undefined);
    let input = Buffer.alloc(0);
    let upstream: Socket | undefined;
    const onData = (chunk: Buffer): void => {
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      client.pause();
      const target = input.subarray(0, end).toString('latin1').split(' ')[1] ?? '';
      targets.push(target);
      if (currentMode === 'deny-video' && target.startsWith('video.tiktok.com:')) {
        client.end('HTTP/1.1 503 Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      upstream = netConnect(targetPort(), '127.0.0.1');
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
  }));
  return { server, targets, setMode: (next) => { currentMode = next; } };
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
  let autoLocal: ControlledProxy;
  let enableAutoFallback = false;
  const events: ProfileProxyStatus[] = [];
  const exitChecks: Array<{ proxyId: string; forceRefresh?: boolean }> = [];
  let releaseThirdExit: (() => void) | undefined;
  let delayThirdExit = true;
  let firstExitFailures = 1;
  let stoppedThirdPrimaryPort: number | undefined;
  const resourceRoutes = new Map<string, ProxyResourceRoute[]>();
  const learnedRoutes: ProxyResourceRoute[] = [];
  const primaryHealthOverrides = new Map<string, boolean>();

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
    autoLocal = controlledProxy('allow', () => portOf(firstPrimary.server));
    servers.push(
      firstPrimary.server, firstBackup.server, secondPrimary.server, secondBackup.server,
      thirdPrimary.server, thirdBackup.server, autoLocal.server,
    );
    await Promise.all(servers.slice(1).map(listen));

    const proxies = new Map([
      ['first-primary', firstPrimary.server], ['first-backup', firstBackup.server],
      ['second-primary', secondPrimary.server], ['second-backup', secondBackup.server],
      ['third-primary', thirdPrimary.server], ['third-backup', thirdBackup.server],
    ]);
    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (_profileId, proxyId) => {
        const server = proxies.get(proxyId);
        if (!server) throw new Error(`未知测试代理 ${proxyId}`);
        return {
          protocol: 'http', host: '127.0.0.1',
          port: server === thirdPrimary.server ? stoppedThirdPrimaryPort ?? portOf(server) : portOf(server),
          fallbackUpstream: enableAutoFallback
            ? { protocol: 'http' as const, host: '127.0.0.1', port: portOf(autoLocal.server) }
            : undefined,
        };
      },
      resolveLocalBackup: () => ({
        protocol: 'http', host: '127.0.0.1', port: portOf(firstBackup.server),
      }),
      resolveProxyResourceRoutes: (profileId) => resourceRoutes.get(profileId) ?? [],
      onProxyResourceRouteLearned: (route) => {
        learnedRoutes.push(route);
        resourceRoutes.set(route.profileId, [...(resourceRoutes.get(route.profileId) ?? []), route]);
      },
      resolveProxyExit: async (proxyId, forceRefresh) => {
        exitChecks.push({ proxyId, forceRefresh });
        if (proxyId === 'first-backup' && firstExitFailures > 0) {
          firstExitFailures -= 1;
          throw new Error('controlled transient exit check failure');
        }
        if (proxyId === 'third-backup' && delayThirdExit) {
          delayThirdExit = false;
          await new Promise<void>((resolve) => { releaseThirdExit = resolve; });
        }
        return {
          proxyId, checkedAt: new Date().toISOString(), reachable: primaryHealthOverrides.get(proxyId) ?? true,
          exitIp: {
          'first-backup': '198.51.100.50', 'second-backup': '198.51.100.60',
          'third-backup': '198.51.100.70', [LOCAL_BACKUP_PROXY_ID]: '198.51.100.80',
        }[proxyId],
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

    await firstPage.goto(target('seller.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await secondPage.goto(target('video.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await thirdPage.goto(target('video.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await firstPage.locator('#result').textContent()).toContain('seller.tiktok.com');
    expect(await secondPage.locator('#result').textContent()).toContain('video.tiktok.com');
    expect(await bannerText(firstPage)).toBe('');
    expect(await bannerText(secondPage)).toBe('');
    await expect.poll(() => kernel.getProxyStatus(third.id)?.backupExitStatus, { timeout: 5000 }).toBe('checking');
    expect(await bannerText(thirdPage)).toBe('');
    if (!releaseThirdExit) throw new Error('备用出口实时探测尚未开始');
    releaseThirdExit();
    await expect.poll(() => kernel.getProxyStatus(third.id)?.routes[0]?.backupExitIp, { timeout: 5000 }).toBe('198.51.100.70');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');

    await firstPage.goto(target('video.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await firstPage.locator('#result').textContent()).toContain('video.tiktok.com');
    await expect.poll(() => kernel.getProxyStatus(first.id)?.backupExitStatus, { timeout: 1000 }).toBe('retry-scheduled');
    expect(kernel.getProxyStatus(first.id)?.backupExitStatus).toBe('retry-scheduled');
    await expect.poll(() => kernel.getProxyStatus(first.id)?.routes[0]?.backupExitIp, { timeout: 12000 }).toBe('198.51.100.50');
    expect(kernel.getProxyStatus(first.id)).toMatchObject({
      active: 'partial-backup', backupExitStatus: 'verified', switchedHostCount: 1,
    });
    expect(exitChecks.filter((item) => item.proxyId === 'first-backup')).toHaveLength(2);
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(secondBackup.targets).toEqual([]);
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');
    expect(thirdPrimary.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(1);
    expect(thirdBackup.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(1);
    expect(exitChecks).toEqual(expect.arrayContaining([
      { proxyId: 'first-backup', forceRefresh: true },
      { proxyId: 'third-backup', forceRefresh: true },
    ]));
    expect(exitChecks.some((item) => item.proxyId === 'second-backup')).toBe(false);

    await firstPage.goto(target('seller.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => kernel.getProxyStatus(first.id)?.routes[0]?.backupExitIp, { timeout: 5000 }).toBe('198.51.100.50');
    expect(await bannerText(firstPage)).toBe('');
    const newTab = await firstContext.newPage();
    await newTab.goto(target('seller.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => kernel.getProxyStatus(first.id)?.routes[0]?.backupExitIp, { timeout: 5000 }).toBe('198.51.100.50');
    expect(await bannerText(newTab)).toBe('');
    expect(firstPrimary.targets.filter((target) => target.startsWith('video.tiktok.com:'))).toHaveLength(1);

    expect(await firstPage.title()).not.toContain('⚠');
    const nativeBeforeRestore = await kernel.inspectNativeProxyStatus(first.id);
    if (nativeBeforeRestore) expect(nativeBeforeRestore.visibleCount).toBe(1);
    firstPrimary.setMode('allow');
    expect(kernel.restorePrimaryProxy(first.id)).toMatchObject({
      active: 'primary', switchedHostCount: 0, routes: [], backupExitStatus: undefined,
    });
    expect(events.at(-1)).toMatchObject({ profileId: first.id, active: 'primary' });
    await firstPage.goto(target('video.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(firstPrimary.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(2);
    expect(firstBackup.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(1);
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');
    expect(await bannerText(firstPage)).toBe('');
    expect(kernel.getProxyStatus(first.id)).toMatchObject({ active: 'primary', routes: [] });
    if (nativeBeforeRestore) {
      await expect.poll(async () => (await kernel.inspectNativeProxyStatus(first.id))?.visibleCount)
        .toBe(1);
      expect((await kernel.inspectNativeProxyStatus(third.id))?.visibleCount).toBe(1);
      expect(await thirdPage.title()).not.toContain('⚠');
    }

    await secondPage.goto(target('seller.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await bannerText(secondPage)).toBe('');
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(events.filter((event) => event.profileId === first.id).every((event) => event.profileId === 'first')).toBe(true);
    expect(events.filter((event) => event.profileId === second.id).every((event) => event.profileId === 'second')).toBe(true);
    expect(events.filter((event) => event.profileId === third.id).every((event) => event.profileId === 'third')).toBe(true);

    await kernel.close(first.id);
    expect(kernel.getProxyStatus(first.id)).toBeUndefined();
    expect(() => kernel.restorePrimaryProxy(first.id)).toThrowError(expect.objectContaining({
      code: 'E_PROFILE_NOT_RUNNING',
    }));
    expect(kernel.getProxyStatus(second.id)?.active).toBe('primary');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('partial-backup');
    await kernel.close(second.id);
    await kernel.close(third.id);

    stoppedThirdPrimaryPort = portOf(thirdPrimary.server);
    await new Promise<void>((resolve) => thirdPrimary.server.close(() => resolve()));
    // 场景是主代理真的全挂：TCP 拒绝与完整链路实时健康必须一致，不能只停 socket 却上报健康。
    primaryHealthOverrides.set('third-primary', false);
    await kernel.launch(third, { profileId: third.id });
    const globalBackupPage = kernel.getAutomationContext(third.id).pages()[0]
      ?? await kernel.getAutomationContext(third.id).newPage();
    await globalBackupPage.goto(target('seller.tiktok.com'), { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => kernel.getProxyStatus(third.id)?.active, { timeout: 5000 }).toBe('backup');
    expect(await bannerText(globalBackupPage)).toBe('');
    await expect.poll(() => kernel.getProxyStatus(third.id)?.routes[0]?.backupExitIp, { timeout: 5000 }).toBe('198.51.100.70');
    expect(kernel.getProxyStatus(third.id)?.active).toBe('backup');
    const nativeBackup = await kernel.inspectNativeProxyStatus(third.id);
    if (nativeBackup) expect(nativeBackup.message).toContain('出口 IP：198.51.100.70');
    await kernel.close(third.id);
    primaryHealthOverrides.delete('third-primary');
  }, 90000);

  it('普通代理优先直连，直连代理 TCP 失败后才经自动本地链路恢复', async () => {
    enableAutoFallback = true;
    if (stoppedThirdPrimaryPort === undefined) {
      stoppedThirdPrimaryPort = portOf(thirdPrimary.server);
      await new Promise<void>((resolve) => thirdPrimary.server.close(() => resolve()));
    }
    const directProfile: BrowserProfile = {
      ...makeProfile(dir, 'auto-direct', 'unused'), proxyId: 'first-primary',
      backupProxyId: undefined, proxyFailover: undefined,
    };
    await kernel.launch(directProfile, { profileId: directProfile.id });
    const directContext = kernel.getAutomationContext(directProfile.id);
    const directPage = directContext.pages()[0] ?? await directContext.newPage();
    await directPage.goto(`http://seller.tiktok.com:${portOf(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await directPage.locator('#result').textContent()).toContain('seller.tiktok.com');
    expect(autoLocal.targets).toEqual([]);
    await kernel.close(directProfile.id);

    const fallbackProfile: BrowserProfile = {
      ...makeProfile(dir, 'auto-fallback', 'unused'), proxyId: 'third-primary',
      backupProxyId: undefined, proxyFailover: undefined,
    };
    await kernel.launch(fallbackProfile, { profileId: fallbackProfile.id });
    const fallbackContext = kernel.getAutomationContext(fallbackProfile.id);
    const fallbackPage = fallbackContext.pages()[0] ?? await fallbackContext.newPage();
    await fallbackPage.goto(`http://seller.tiktok.com:${portOf(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await fallbackPage.locator('#result').textContent()).toContain('seller.tiktok.com');
    expect(autoLocal.targets.length).toBeGreaterThan(0);
    expect(autoLocal.targets.every((target) => target === `127.0.0.1:${stoppedThirdPrimaryPort!}`)).toBe(true);
    expect(firstPrimary.targets.filter((target) => target.startsWith('seller.tiktok.com:')).length)
      .toBeGreaterThan(0);
    await kernel.close(fallbackProfile.id);
  }, 30000);

  it('主代理失败时由内置本地代理接管，不能直连或查询备用凭据', async () => {
    firstPrimary.setMode('deny-video');
    const localProfile: BrowserProfile = {
      ...makeProfile(dir, 'local-backup', LOCAL_BACKUP_PROXY_ID), proxyId: 'first-primary',
    };
    const backupConnectionsBefore = firstBackup.targets.filter((item) => item.startsWith('video.tiktok.com:')).length;
    await kernel.launch(localProfile, { profileId: localProfile.id });
    const context = kernel.getAutomationContext(localProfile.id);
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(`http://video.tiktok.com:${portOf(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(await page.locator('#result').textContent()).toContain('video.tiktok.com');
    await expect.poll(() => kernel.getProxyStatus(localProfile.id)?.routes[0]?.backupExitIp, { timeout: 5000 })
      .toBe('198.51.100.80');
    expect(kernel.getProxyStatus(localProfile.id)).toMatchObject({
      active: 'partial-backup', backupProxyId: LOCAL_BACKUP_PROXY_ID, switchedHostCount: 1,
    });
    expect(firstBackup.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(backupConnectionsBefore + 1);
    expect(await page.title()).not.toContain('⚠');
    const native = await kernel.inspectNativeProxyStatus(localProfile.id);
    if (native) expect(native.visibleCount).toBe(1);
    else expect(await bannerText(page)).toBe('');
    await kernel.close(localProfile.id);
    expect(kernel.getProxyStatus(localProfile.id)).toBeUndefined();
  }, 30000);

  it('固定资源经真实 Chromium 直达备用，手动恢复与浏览器重启都不会清除规则', async () => {
    firstPrimary.setMode('allow');
    const profile: BrowserProfile = { ...makeProfile(dir, 'fixed-resource', 'first-backup'), proxyId: 'first-primary' };
    const now = new Date().toISOString();
    resourceRoutes.set(profile.id, [{
      profileId: profile.id, host: 'video.tiktok.com', port: portOf(web), scheme: 'http',
      mode: 'backup-only', source: 'manual', evidenceCount: 0, createdAt: now, updatedAt: now,
    }]);
    const primaryVideoBefore = firstPrimary.targets.filter((item) => item.startsWith('video.tiktok.com:')).length;
    const backupVideoBefore = firstBackup.targets.filter((item) => item.startsWith('video.tiktok.com:')).length;

    for (let launch = 0; launch < 2; launch += 1) {
      await kernel.launch(profile, { profileId: profile.id });
      const context = kernel.getAutomationContext(profile.id);
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(`http://video.tiktok.com:${portOf(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
      expect(await page.locator('#result').textContent()).toContain('video.tiktok.com');
      expect(kernel.getProxyStatus(profile.id)?.routes).toEqual([
        expect.objectContaining({ kind: 'fixed-resource', host: 'video.tiktok.com', pinnedForSession: true }),
      ]);
      kernel.restorePrimaryProxy(profile.id);
      expect(kernel.getProxyStatus(profile.id)?.routes).toHaveLength(1);
      await kernel.close(profile.id);
    }
    expect(firstPrimary.targets.filter((item) => item.startsWith('video.tiktok.com:'))).toHaveLength(primaryVideoBefore);
    expect(firstBackup.targets.filter((item) => item.startsWith('video.tiktok.com:')).length)
      .toBeGreaterThanOrEqual(backupVideoBefore + 2);
    expect(learnedRoutes).toEqual([]);
  }, 45000);

  it('主代理全挂后真实 Chromium 自动恢复，只清临时状态并保留固定资源', async () => {
    enableAutoFallback = false;
    expect(stoppedThirdPrimaryPort).toBeDefined();
    primaryHealthOverrides.set('third-primary', false);
    const profile: BrowserProfile = { ...makeProfile(dir, 'global-recovery', 'third-backup'), proxyId: 'third-primary' };
    const now = new Date().toISOString();
    resourceRoutes.set(profile.id, [{
      profileId: profile.id, host: 'fixed.tiktok.com', port: portOf(web), scheme: 'http',
      mode: 'backup-only', source: 'manual', evidenceCount: 0, createdAt: now, updatedAt: now,
    }]);
    await kernel.launch(profile, { profileId: profile.id });
    const context = kernel.getAutomationContext(profile.id);
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(`http://seller.tiktok.com:${portOf(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await expect.poll(() => kernel.getProxyStatus(profile.id)?.active, { timeout: 5000 }).toBe('backup');
    const native = await kernel.inspectNativeProxyStatus(profile.id);
    if (native) {
      await expect.poll(async () => (await kernel.inspectNativeProxyStatus(profile.id))?.message)
        .toContain('当前线路：备用代理');
      expect(await page.title()).not.toContain('⚠');
    } else {
      await expect.poll(() => page.title()).toContain('⚠ 备用代理');
    }
    expect(kernel.getProxyStatus(profile.id)?.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'temporary-profile', scope: 'profile', pinnedForSession: false }),
      expect.objectContaining({ kind: 'fixed-resource', host: 'fixed.tiktok.com' }),
    ]));
    expect(kernel.getProxyStatus(profile.id)?.routes.some((route) => route.kind === 'temporary-host')).toBe(false);

    thirdPrimary.setMode('allow');
    await new Promise<void>((resolve) => thirdPrimary.server.listen(stoppedThirdPrimaryPort!, '127.0.0.1', resolve));
    primaryHealthOverrides.set('third-primary', true);
    await expect.poll(() => kernel.getProxyStatus(profile.id)?.active, { timeout: 30000, interval: 500 }).toBe('partial-backup');
    await expect.poll(() => page.title()).not.toContain('⚠');
    expect(kernel.getProxyStatus(profile.id)?.routes).toEqual([
      expect.objectContaining({ kind: 'fixed-resource', host: 'fixed.tiktok.com' }),
    ]);
    expect(kernel.getProxyStatus(profile.id)?.primaryRecovery).toBeUndefined();

    const primarySellerBefore = thirdPrimary.targets.filter((item) => item.startsWith('seller.tiktok.com:')).length;
    await page.goto(`http://seller.tiktok.com:${portOf(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(thirdPrimary.targets.filter((item) => item.startsWith('seller.tiktok.com:')).length)
      .toBeGreaterThan(primarySellerBefore);
    expect(learnedRoutes).toEqual([]);
    await kernel.close(profile.id);
    primaryHealthOverrides.delete('third-primary');
  }, 60000);
});
