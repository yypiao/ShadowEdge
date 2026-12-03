import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { chromium, type Browser, type Page } from 'patchright';
import { ChromiumCdpDriver } from '../src/drivers/chromium-cdp.js';
import type { RunningInstance } from '../src/driver.js';
import { installNetworkFailureFailover } from '../src/network-failover.js';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

/** 本地确定性断连用于验证真实 CDP 事件，不依赖公网偶发故障。 */
describe.skipIf(!SMOKE)('真实 Chromium 顶层导航安全重试', () => {
  let dir: string;
  let server: Server;
  let origin: string;
  let instance: RunningInstance;
  let browser: Browser;
  let page: Page;
  let uninstall: () => Promise<void>;
  const sockets = new Set<Socket>();
  const hits = new Map<string, number>();

  const hit = (path: string): number => {
    const count = (hits.get(path) ?? 0) + 1;
    hits.set(path, count);
    return count;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-navigation-retry-'));
    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://local.test').pathname;
      const count = hit(path);
      if (path === '/recover' && count <= 2) {
        request.socket.destroy();
        return;
      }
      if (path === '/always-fail' || path === '/post' || path === '/frame-fail') {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (path === '/recover') {
        response.end('<!doctype html><title>Recovered</title><h1>Recovered</h1>');
      } else if (path === '/frame-host') {
        response.end(
          `<!doctype html><title>Frame host</title><iframe src="${origin}/frame-fail"></iframe>`,
        );
      } else {
        response.end('<!doctype html><title>Normal</title><h1>Normal</h1>');
      }
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试站点未能分配端口');
    origin = `http://127.0.0.1:${address.port}`;

    const now = new Date().toISOString();
    const profile: BrowserProfile = {
      id: 'navigation-retry-smoke',
      orgId: 'local',
      name: 'navigation-retry-smoke',
      kernel: 'chromium-patched',
      fingerprint: generateFingerprint({ seed: 'navigation-retry-smoke', platform: 'host' }),
      ownerId: 'local',
      sharedWith: [],
      storage: { userDataDir: join(dir, 'profile') },
      startupUrls: [],
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    };
    instance = await new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false }).launch({
      profile,
      options: { profileId: profile.id, remoteDebugging: true },
      routeDisplay: { hasProxy: false },
    });
    browser = await chromium.connectOverCDP(instance.wsEndpoint!);
    const context = browser.contexts()[0]!;
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto('about:blank');
    uninstall = await installNetworkFailureFailover(context, vi.fn());
  }, 90000);

  afterAll(async () => {
    await uninstall?.();
    await browser?.close().catch(() => undefined);
    await instance?.close().catch(() => undefined);
    for (const socket of sockets) socket.destroy();
    if (server)
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    rmSync(dir, { recursive: true, force: true });
  }, 30000);

  it('正常页面不重试，失败页面自动恢复且最多重试一次', async () => {
    await page.goto(`${origin}/normal`);
    await page.getByRole('heading', { name: 'Normal' }).waitFor();
    expect(hits.get('/normal')).toBe(1);

    // 前两次覆盖 Chromium 可能的原生重试；第三次成功才能证明应用恢复了当前导航。
    await page.goto(`${origin}/recover`).catch(() => undefined);
    await page.getByRole('heading', { name: 'Recovered' }).waitFor({ timeout: 15000 });
    expect(hits.get('/recover')).toBe(3);

    await page.goto(`${origin}/always-fail`).catch(() => undefined);
    await expect.poll(() => hits.get('/always-fail'), { timeout: 15000 }).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(300);
    const stoppedAt = hits.get('/always-fail');
    await page.waitForTimeout(300);
    expect(hits.get('/always-fail')).toBe(stoppedAt);
  }, 45000);

  it('POST 与 iframe 失败不自动重试', async () => {
    await page.goto(`${origin}/normal`);
    await page.setContent(
      `<form method="post" action="${origin}/post"><input name="proof" value="do-not-replay"></form>`,
    );
    await page.evaluate(() => {
      document.querySelector('form')?.submit();
    });
    await expect.poll(() => hits.get('/post'), { timeout: 15000 }).toBe(1);
    await page.waitForTimeout(300);
    expect(hits.get('/post')).toBe(1);

    // Chromium 自身可能重试 iframe；对比安装前后的增量，确保本功能没有额外重放。
    await uninstall();
    hits.delete('/frame-fail');
    await page.goto(`${origin}/frame-host`).catch(() => undefined);
    await expect.poll(() => hits.get('/frame-fail'), { timeout: 15000 }).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    const nativeIframeHits = hits.get('/frame-fail');

    uninstall = await installNetworkFailureFailover(page.context(), vi.fn());
    hits.delete('/frame-fail');
    await page.goto(`${origin}/frame-host`).catch(() => undefined);
    await expect.poll(() => hits.get('/frame-fail'), { timeout: 15000 }).toBe(nativeIframeHits);
    await page.waitForTimeout(300);
    expect(hits.get('/frame-fail')).toBe(nativeIframeHits);
  }, 45000);
});
