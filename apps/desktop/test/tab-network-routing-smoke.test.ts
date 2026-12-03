import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import {
  BrowserKernel,
  ChromiumCdpDriver,
  createNativeTabNetworkRouter,
} from '@shadowedge/kernel';
import type { Page } from 'patchright';
import { openStartupPages } from '../src/main/services/profile-state.js';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
// 旧内核没有新窗口标签开关，代理环境会隐藏整个线路控件；含 0017 的新内核保留锁定控件。
const expectedProxiedControlVisible = process.env.SHADOWEDGE_LEGACY_PROXY_CONTROLS !== '1';
const sockets = new Set<Socket>();
const netServers: NetServer[] = [];

interface WebRequest {
  host: string;
  path: string;
  cookie: string;
}

interface ControlledProxy {
  server: NetServer;
  targets: string[];
  responses: string[];
}

function listen(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function portOf(server: HttpServer | NetServer): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务尚未监听');
  return address.port;
}

function track(server: NetServer): NetServer {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return server;
}

/** 中继总是向上游发 CONNECT；测试代理解析目标但统一回连本机 Web 服务。 */
function controlledProxy(targetPort: () => number): ControlledProxy {
  const targets: string[] = [];
  const responses: string[] = [];
  const server = track(netConnectServer());
  return { server, targets, responses };

  function netConnectServer(): NetServer {
    return createNetServer((client) => {
      let input = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        input = Buffer.concat([input, chunk]);
        const end = input.indexOf('\r\n\r\n');
        if (end < 0) return;
        client.off('data', onData);
        const header = input.subarray(0, end).toString('latin1');
        const method = header.split(' ')[0];
        const target = header.split(' ')[1] ?? '';
        if (method !== 'CONNECT') {
          client.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
          return;
        }
        targets.push(target);
        const upstream = netConnect(targetPort(), '127.0.0.1');
        upstream.on('data', (chunk) => {
          responses.push(`${target} ${chunk.toString('latin1').slice(0, 160)}`);
        });
        upstream.once('connect', () => {
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
          const remainder = input.subarray(end + 4);
          if (remainder.length) upstream.write(remainder);
          client.pipe(upstream).pipe(client);
        });
        upstream.once('error', () => client.destroy());
      };
      client.on('data', onData);
    });
  }
}

function makeProfile(dir: string, id: string, proxied = true): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id, orgId: 'local', name: id, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({
      seed: `t68-${id}`, platform: 'host', catalogVersion: CURRENT_CATALOG_VERSION,
    }),
    proxyId: proxied ? `${id}-primary` : undefined,
    ownerId: 'local-user', sharedWith: [],
    storage: { userDataDir: join(dir, id) },
    startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
  };
}

async function openSocket(page: Page, url: string): Promise<string> {
  return page.evaluate((socketUrl) => new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(socketUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('WebSocket timeout'));
    }, 8000);
    socket.onmessage = () => {
      clearTimeout(timer);
      socket.close();
      resolve('message');
    };
    socket.onerror = () => {
      clearTimeout(timer);
      socket.close();
      reject(new Error('WebSocket failed'));
    };
  }), url);
}

async function fetchWithServiceWorker(page: Page, url: string): Promise<string> {
  return page.evaluate(async (targetUrl) => {
    const registration = await navigator.serviceWorker.register('/routing-service-worker.js');
    const worker = registration.active ?? registration.installing ?? registration.waiting;
    if (!worker) throw new Error('ServiceWorker not active');
    if (worker.state !== 'activated') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ServiceWorker activation timeout')), 8000);
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated') {
            clearTimeout(timer);
            resolve();
          } else if (worker.state === 'redundant') {
            clearTimeout(timer);
            reject(new Error('ServiceWorker became redundant'));
          }
        });
      });
    }
    const channel = new MessageChannel();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ServiceWorker fetch timeout')), 8000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        channel.port1.close();
        const result = String(event.data);
        if (result.startsWith('ERROR:')) reject(new Error(result));
        else resolve(result);
      };
      worker.postMessage(targetUrl, [channel.port2]);
    });
  }, url);
}

async function fetchWithSharedWorker(page: Page, url: string): Promise<string> {
  return page.evaluate((targetUrl) => {
    const worker = new SharedWorker('/routing-shared-worker.js');
    worker.port.start();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SharedWorker fetch timeout')), 8000);
      worker.port.onmessage = (event) => {
        clearTimeout(timer);
        worker.port.close();
        const result = String(event.data);
        if (result.startsWith('ERROR:')) reject(new Error(result));
        else resolve(result);
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        worker.port.close();
        reject(new Error(event.message));
      };
      worker.port.postMessage(targetUrl);
    });
  }, url);
}

describe.skipIf(!SMOKE)('真实 Chromium 按站点按 Tab 网络路由', () => {
  let dir: string;
  let kernel: BrowserKernel;
  let web: HttpServer;
  let firstProxy: ControlledProxy;
  let secondProxy: ControlledProxy;
  let first: BrowserProfile;
  let second: BrowserProfile;
  let unproxied: BrowserProfile;
  const requests: WebRequest[] = [];
  const webSocketUpgrades: string[] = [];
  const slowRequests: Array<() => void> = [];

  const url = (host: string, path = '/'): string => `http://${host}:${portOf(web)}${path}`;
  const targetCount = (proxy: ControlledProxy, host: string): number =>
    proxy.targets.filter((target) => target.startsWith(`${host}:`)).length;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-tab-routing-'));
    web = createHttpServer((request, response) => {
      const host = request.headers.host?.split(':')[0] ?? 'unknown';
      const requestTarget = request.url ?? '/';
      // HTTP 代理新连接可使用 absolute-form，直连/复用连接常为 origin-form。
      const path = /^https?:\/\//.test(requestTarget)
        ? new URL(requestTarget).pathname
        : requestTarget;
      requests.push({ host, path, cookie: request.headers.cookie ?? '' });
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'content-type, x-shadowedge-route-test');
      if (request.method === 'OPTIONS') {
        response.writeHead(204).end();
        return;
      }
      const redirectDestinations: Record<string, string> = {
        '/redirect-to-platform': 'redirect.tiktok.com',
        '/redirect-to-ordinary': 'ordinary-direct-redirect.example',
        '/redirect-to-ordinary-frame': 'ordinary-redirect.example',
        '/redirect-to-ordinary-auto': 'ordinary-after-platform.example',
        '/redirect-to-ordinary-forced': 'ordinary-forced-redirect.example',
      };
      const destination = redirectDestinations[path];
      if (destination) {
        response.writeHead(302, {
          Location: `http://${destination}:${portOf(web)}/redirected`,
        }).end();
        return;
      }
      if (path === '/upload-worker.js') {
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        response.end(`self.onmessage = async (event) => {
          const result = await fetch(event.data, { method: 'POST', body: 'worker-mp4-bytes' });
          self.postMessage(await result.text());
        };`);
        return;
      }
      if (path === '/routing-service-worker.js') {
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        response.end(`self.addEventListener('install', () => self.skipWaiting());
          self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
          self.addEventListener('message', (event) => {
            const work = fetch(event.data, {
              method: 'POST', body: 'service-worker-bytes',
              headers: { 'x-shadowedge-route-test': 'preflight' },
            })
              .then(async (result) => {
                if (!result.ok) throw new Error('HTTP ' + result.status);
                event.ports[0].postMessage(await result.text());
              })
              .catch((error) => event.ports[0].postMessage('ERROR:' + error.message));
            event.waitUntil(work);
          });`);
        return;
      }
      if (path === '/routing-shared-worker.js') {
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        response.end(`self.onconnect = (event) => {
          const port = event.ports[0];
          port.onmessage = async (message) => {
            try {
              const result = await fetch(message.data, {
                method: 'POST', body: 'shared-worker-bytes',
                headers: { 'x-shadowedge-route-test': 'preflight' },
              });
              if (!result.ok) throw new Error('HTTP ' + result.status);
              port.postMessage(await result.text());
            } catch (error) {
              port.postMessage('ERROR:' + error.message);
            }
          };
        };`);
        return;
      }
      const frameHosts: Record<string, string> = {
        '/platform-with-frame': 'ordinary-frame.example',
        '/platform-with-redirect-frame': 'seller.tiktok.com',
        '/direct-with-frame': 'direct-frame.example',
      };
      const frameHost = frameHosts[path];
      if (frameHost) {
        const framePath = path === '/platform-with-redirect-frame' ? '/redirect-to-ordinary-frame' : '/subframe';
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><iframe src="http://${frameHost}:${portOf(web)}${framePath}"></iframe>`);
        return;
      }
      if (path === '/cookie') {
        response.setHeader('Set-Cookie', 't68-shared=shared-login; Domain=tiktok.com; Path=/');
      }
      if (path === '/slow-upload') {
        slowRequests.push(() => {
          response.writeHead(200, { 'Content-Type': 'text/plain' }).end('uploaded-once');
        });
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>${host}</title><main id="result">${host}:${path}</main>`);
    });
    web.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    web.on('upgrade', (request, socket) => {
      webSocketUpgrades.push(`${request.headers.host ?? 'unknown'}${request.url ?? '/'}`);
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
        // 服务端发送原始二进制 "ok" 文本帧，不能按 UTF-8 编码 0x81。
        Buffer.from([0x81, 0x02, 0x6f, 0x6b]),
      ]));
    });
    await listen(web);
    firstProxy = controlledProxy(() => portOf(web));
    secondProxy = controlledProxy(() => portOf(web));
    netServers.push(firstProxy.server, secondProxy.server);
    await Promise.all(netServers.map(listen));

    const proxies = new Map([
      ['first-primary', firstProxy.server], ['second-primary', secondProxy.server],
    ]);
    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (_profileId, proxyId) => {
        const server = proxies.get(proxyId);
        if (!server) throw new Error('未知测试代理');
        return {
          protocol: 'http', host: '127.0.0.1', port: portOf(server),
          label: proxyId === 'first-primary' ? '英国 3 · 宁波' : '第二环境主代理',
        };
      },
    });
    first = makeProfile(dir, 'first');
    second = makeProfile(dir, 'second');
    unproxied = makeProfile(dir, 'unproxied', false);
    const extraArgs = [
      '--host-resolver-rules='
      + 'MAP seller.tiktok.com 127.0.0.1,'
      + 'MAP direct-seller.tiktok.com 127.0.0.1,'
      + 'MAP direct-leave.tiktok.com 127.0.0.1,'
      + 'MAP redirect.tiktok.com 127.0.0.1,'
      + 'MAP leave.tiktok.com 127.0.0.1,'
      + 'MAP forced.tiktok.com 127.0.0.1,'
      + 'MAP stable-platform.tiktok.com 127.0.0.1,'
      + 'MAP second-instance.tiktok.com 127.0.0.1,'
      + 'MAP second-direct.tiktok.com 127.0.0.1,'
      + 'MAP worker-platform-page.tiktok.com 127.0.0.1,'
      + 'MAP service-platform.tiktok.com 127.0.0.1,'
      + 'MAP shared-platform.tiktok.com 127.0.0.1,'
      + 'MAP resource.tiktok.com 127.0.0.1,'
      + 'MAP upload.example 127.0.0.1,'
      + 'MAP slow-upload.example 127.0.0.1,'
      + 'MAP worker-upload.example 127.0.0.1,'
      + 'MAP ordinary-frame.example 127.0.0.1,'
      + 'MAP direct-frame.example 127.0.0.1,'
      + 'MAP ordinary.example 127.0.0.1,'
      + 'MAP ordinary-direct-redirect.example 127.0.0.1,'
      + 'MAP ordinary-redirect.example 127.0.0.1,'
      + 'MAP ordinary-after-platform.example 127.0.0.1,'
      + 'MAP ordinary-forced-page.example 127.0.0.1,'
      + 'MAP ordinary-forced-redirect.example 127.0.0.1,'
      + 'MAP ordinary-navigation.example 127.0.0.1,'
      + 'MAP ordinary-resource.example 127.0.0.1,'
      + 'MAP startup-ip.example 127.0.0.1,'
      + 'MAP first-instance.example 127.0.0.1,'
      + 'MAP ws-platform.example 127.0.0.1,'
      + 'MAP ws-direct.example 127.0.0.1,'
      + 'MAP worker-page.example 127.0.0.1,'
      + 'MAP service-ordinary.example 127.0.0.1,'
      + 'MAP service-platform-ordinary.example 127.0.0.1,'
      + 'MAP shared-ordinary.example 127.0.0.1,'
      + 'MAP shared-platform-ordinary.example 127.0.0.1,'
      + 'MAP unproxied.example 127.0.0.1',
      '--proxy-bypass-list=<-loopback>',
      // 测试域名统一映射到 127.0.0.1；避免 LNA 在发出请求前拦截跨域 iframe。
      '--disable-features=LocalNetworkAccessChecks',
      // ServiceWorker 只暴露给安全上下文；仅把两个本地测试页面来源标记为安全。
      '--unsafely-treat-insecure-origin-as-secure='
      + `http://worker-page.example:${portOf(web)},http://worker-platform-page.tiktok.com:${portOf(web)}`,
    ];
    await kernel.launch(first, { profileId: first.id, primaryExitIp: '203.0.113.10', extraArgs });
    await kernel.launch(second, { profileId: second.id, extraArgs });
    await kernel.launch(unproxied, {
      profileId: unproxied.id,
      extraArgs: [...extraArgs, '--no-proxy-server'],
    });
  }, 90000);

  afterAll(async () => {
    for (const release of slowRequests.splice(0)) release();
    await kernel?.closeAll().catch(() => undefined);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => web?.close(() => resolve()));
    await Promise.all(netServers.splice(0).map((server) => new Promise<void>((resolve) =>
      server.close(() => resolve()))));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('双 Tab 不同出口、共享 Cookie、跨域导航、上传与 WebSocket 均遵守策略', async () => {
    const context = kernel.getAutomationContext(first.id);
    const platformPage = context.pages()[0] ?? await context.newPage();
    const directPage = await context.newPage();

    await platformPage.bringToFront();
    const initial = await kernel.inspectTabNetworkRouting(first.id, platformPage);
    expect(initial).toMatchObject({
      mode: 'auto', controlVisible: expectedProxiedControlVisible, platformTab: false,
    });
    expect(initial.tabId).toBeGreaterThan(0);
    const native = await kernel.inspectNativeProxyStatus(first.id);
    if (expectedProxiedControlVisible) {
      expect(native).toMatchObject({ visibleCount: 1 });
      expect(native?.message).toContain('主代理 · 英国 3 · 宁波');
      expect(native?.message).toContain('出口 IP：203.0.113.10');
    } else {
      // 旧内核把状态展示与 --window-name 绑定；隐藏旧线路控件时也会隐藏该状态入口。
      expect(native?.visibleCount ?? 0).toBe(0);
    }

    await platformPage.goto(url('seller.tiktok.com', '/cookie'), { waitUntil: 'domcontentloaded' });
    const platformProxyConnections = targetCount(firstProxy, 'seller.tiktok.com');
    expect(platformProxyConnections).toBeGreaterThan(0);
    expect(await kernel.inspectTabNetworkRouting(first.id, platformPage)).toMatchObject({
      mode: 'auto', route: 'proxy', platformTab: expectedProxiedControlVisible, tabId: initial.tabId,
    });

    await expect(kernel.setTabProxyMode(first.id, directPage, 'direct')).rejects.toMatchObject({
      code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
    });
    const direct = await kernel.inspectTabNetworkRouting(first.id, directPage);
    await directPage.goto(url('direct-seller.tiktok.com', '/cookie'), { waitUntil: 'domcontentloaded' });
    expect(direct.tabId).not.toBe(initial.tabId);
    expect(targetCount(firstProxy, 'seller.tiktok.com')).toBe(platformProxyConnections);
    expect(targetCount(firstProxy, 'direct-seller.tiktok.com')).toBeGreaterThan(0);

    // 代理锁定跨“平台 → 普通站”重定向仍然有效，不能从下一跳泄漏到本地网络。
    const directLeaveBefore = targetCount(firstProxy, 'direct-leave.tiktok.com');
    const directRedirectBefore = targetCount(firstProxy, 'ordinary-direct-redirect.example');
    await directPage.goto(url('direct-leave.tiktok.com', '/redirect-to-ordinary'), {
      waitUntil: 'domcontentloaded',
    });
    expect(targetCount(firstProxy, 'seller.tiktok.com')).toBe(platformProxyConnections);
    expect(targetCount(firstProxy, 'direct-leave.tiktok.com')).toBeGreaterThan(directLeaveBefore);
    expect(targetCount(firstProxy, 'ordinary-direct-redirect.example'))
      .toBeGreaterThan(directRedirectBefore);

    const cookieRequests = requests.filter((request) => request.path === '/cookie');
    expect(cookieRequests).toHaveLength(2);
    expect(cookieRequests[0]!.cookie).toBe('');
    expect(cookieRequests[1]!.cookie).toContain('t68-shared=shared-login');

    // 平台 Tab 的第三方 MP4 上传仍走代理；切换进行中的上传不会重放。
    const uploadBefore = targetCount(firstProxy, 'upload.example');
    await platformPage.evaluate(async (uploadUrl) => {
      const response = await fetch(uploadUrl, { method: 'POST', body: 'mp4-bytes' });
      if (!response.ok) throw new Error('upload failed');
    }, url('upload.example', '/upload'));
    expect(targetCount(firstProxy, 'upload.example')).toBeGreaterThan(uploadBefore);

    let slowUploadError = '';
    const slowUpload = platformPage.evaluate(async (uploadUrl) => {
      const response = await fetch(uploadUrl, { method: 'POST', body: 'single-mp4-upload' });
      return response.text();
    }, url('slow-upload.example', '/slow-upload'));
    void slowUpload.catch((error: unknown) => {
      slowUploadError = error instanceof Error ? error.message : String(error);
    });
    try {
      await expect.poll(() => slowRequests.length, { timeout: 8000 }).toBe(1);
    } catch (error) {
      throw new Error(JSON.stringify({
        slowUploadError,
        requests: requests.slice(-12),
        proxyTargets: firstProxy.targets.slice(-12),
        routing: await kernel.inspectTabNetworkRouting(first.id, platformPage),
      }), { cause: error });
    }
    const slowProxyConnections = targetCount(firstProxy, 'slow-upload.example');
    await expect(kernel.setTabProxyMode(first.id, platformPage, 'direct')).rejects.toMatchObject({
      code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
    });
    slowRequests.shift()!();
    await expect(slowUpload).resolves.toBe('uploaded-once');
    expect(targetCount(firstProxy, 'slow-upload.example')).toBe(slowProxyConnections);
    expect(requests.filter((request) => request.path === '/slow-upload')).toHaveLength(1);

    // 跨域 iframe 使用顶层 Tab ID：平台页里的普通子框架及其重定向仍走代理。
    const frameBefore = targetCount(firstProxy, 'ordinary-frame.example');
    await platformPage.goto(url('seller.tiktok.com', '/platform-with-frame'), {
      waitUntil: 'domcontentloaded',
    });
    await expect.poll(() => requests.some((request) => request.path === '/subframe')).toBe(true);
    expect(targetCount(firstProxy, 'ordinary-frame.example')).toBeGreaterThan(frameBefore);
    const redirectFrameBefore = targetCount(firstProxy, 'ordinary-redirect.example');
    const redirectedRequestsBefore = requests.filter((request) => request.path === '/redirected').length;
    await platformPage.goto(url('seller.tiktok.com', '/platform-with-redirect-frame'), {
      waitUntil: 'domcontentloaded',
    });
    await expect.poll(() => requests.filter((request) => request.path === '/redirected').length)
      .toBeGreaterThan(redirectedRequestsBefore);
    expect(targetCount(firstProxy, 'ordinary-redirect.example')).toBeGreaterThan(redirectFrameBefore);

    // DedicatedWorker 有唯一所属 Tab，第三方上传继续继承平台代理。
    const workerUploadBefore = targetCount(firstProxy, 'worker-upload.example');
    await platformPage.evaluate(async (uploadUrl) => new Promise<void>((resolve, reject) => {
      const worker = new Worker('/upload-worker.js');
      const timer = setTimeout(() => reject(new Error('worker upload timeout')), 8000);
      worker.onmessage = () => {
        clearTimeout(timer);
        worker.terminate();
        resolve();
      };
      worker.onerror = () => {
        clearTimeout(timer);
        worker.terminate();
        reject(new Error('worker upload failed'));
      };
      worker.postMessage(uploadUrl);
    }), url('worker-upload.example', '/worker-upload'));
    expect(targetCount(firstProxy, 'worker-upload.example')).toBeGreaterThan(workerUploadBefore);

    // 即使尝试强制直连，代理环境中的 iframe 仍必须进入环境代理。
    await expect(kernel.setTabProxyMode(first.id, directPage, 'direct')).rejects.toMatchObject({
      code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
    });
    const directFrameFailures: string[] = [];
    directPage.on('requestfailed', (request) => {
      directFrameFailures.push(`${request.url()}: ${request.failure()?.errorText ?? 'unknown'}`);
    });
    const directFrameBefore = targetCount(firstProxy, 'direct-frame.example');
    await directPage.goto(url('direct-seller.tiktok.com', '/direct-with-frame'), {
      waitUntil: 'domcontentloaded',
    });
    try {
      await expect.poll(() => requests.some((request) =>
        request.host === 'direct-frame.example' && request.path === '/subframe')).toBe(true);
    } catch (error) {
      throw new Error(JSON.stringify({
        pageUrl: directPage.url(),
        frames: directPage.frames().map((frame) => frame.url()),
        directFrameFailures,
        requests: requests.slice(-12),
        proxyTargets: firstProxy.targets.slice(-12),
        routing: await kernel.inspectTabNetworkRouting(first.id, directPage),
      }), { cause: error });
    }
    expect(targetCount(firstProxy, 'direct-frame.example')).toBeGreaterThan(directFrameBefore);

    // 代理环境中的普通 Tab 及普通子资源也全部走代理，平台资源不例外。
    const ordinaryPage = await context.newPage();
    const ordinaryBefore = targetCount(firstProxy, 'ordinary.example');
    await ordinaryPage.goto(url('ordinary.example'), { waitUntil: 'domcontentloaded' });
    expect(targetCount(firstProxy, 'ordinary.example')).toBeGreaterThan(ordinaryBefore);

    await ordinaryPage.evaluate(async (resourceUrl) => {
      const response = await fetch(resourceUrl, {
        method: 'POST',
        body: 'ordinary-page-bytes',
        headers: { 'x-shadowedge-route-test': 'preflight' },
      });
      if (!response.ok) throw new Error('ordinary subresource failed');
    }, url('ordinary-resource.example', '/ordinary-resource'));
    expect(targetCount(firstProxy, 'ordinary-resource.example')).toBeGreaterThan(0);

    // 自动模式跨“普通站 → 平台”重定向必须在重定向跳切到代理。
    const redirectProxyBefore = targetCount(firstProxy, 'redirect.tiktok.com');
    await ordinaryPage.goto(url('ordinary.example', '/redirect-to-platform'), {
      waitUntil: 'domcontentloaded',
    });
    expect(targetCount(firstProxy, 'redirect.tiktok.com')).toBeGreaterThan(redirectProxyBefore);

    // 平台 → 普通站的自动重定向仍受代理锁定，不得在下一跳恢复本地直连。
    const ordinaryRedirectBefore = targetCount(firstProxy, 'ordinary-after-platform.example');
    await ordinaryPage.goto(url('leave.tiktok.com', '/redirect-to-ordinary-auto'), {
      waitUntil: 'domcontentloaded',
    });
    expect(targetCount(firstProxy, 'ordinary-after-platform.example'))
      .toBeGreaterThan(ordinaryRedirectBefore);
    expect((await kernel.inspectTabNetworkRouting(first.id, ordinaryPage)).route).toBe('proxy');
    await ordinaryPage.goto(url('ordinary.example'), { waitUntil: 'domcontentloaded' });

    const platformResourceBefore = targetCount(firstProxy, 'resource.tiktok.com');
    await ordinaryPage.evaluate(async (resourceUrl) => {
      const response = await fetch(resourceUrl);
      if (!response.ok) throw new Error('platform subresource failed');
    }, url('resource.tiktok.com', '/platform-resource'));
    expect(targetCount(firstProxy, 'resource.tiktok.com')).toBeGreaterThan(platformResourceBefore);

    await kernel.setTabProxyMode(first.id, ordinaryPage, 'proxy');
    const forcedProxyBefore = targetCount(firstProxy, 'ordinary-forced-page.example');
    await ordinaryPage.goto(url('ordinary-forced-page.example', '/forced-proxy'), { waitUntil: 'domcontentloaded' });
    expect(targetCount(firstProxy, 'ordinary-forced-page.example')).toBeGreaterThan(forcedProxyBefore);

    // 强制代理跨“平台 → 普通站”重定向仍走代理，验证共享导航 Factory
    // 不会在重定向时丢失 ResourceRequest 中的 Tab 模式。
    const forcedRedirectBefore = targetCount(firstProxy, 'ordinary-forced-redirect.example');
    await ordinaryPage.goto(url('forced.tiktok.com', '/redirect-to-ordinary-forced'), {
      waitUntil: 'domcontentloaded',
    });
    expect(targetCount(firstProxy, 'ordinary-forced-redirect.example')).toBeGreaterThan(forcedRedirectBefore);

    // 自动模式跨域导航不改变稳定 Tab ID，也不丢模式。
    await kernel.setTabProxyMode(first.id, directPage, 'auto');
    const stableTabId = (await kernel.inspectTabNetworkRouting(first.id, directPage)).tabId;
    await directPage.goto(url('ordinary-navigation.example', '/ordinary-navigation'), { waitUntil: 'domcontentloaded' });
    expect(await kernel.inspectTabNetworkRouting(first.id, directPage)).toMatchObject({
      mode: 'auto', route: 'proxy', platformTab: false, tabId: stableTabId,
    });
    await directPage.goto(url('stable-platform.tiktok.com', '/platform-navigation'), { waitUntil: 'domcontentloaded' });
    expect(await kernel.inspectTabNetworkRouting(first.id, directPage)).toMatchObject({
      mode: 'auto', route: 'proxy', platformTab: expectedProxiedControlVisible, tabId: stableTabId,
    });

    // 代理环境中的平台与普通 WebSocket 均走代理。
    const wsBefore = targetCount(firstProxy, 'ws-platform.example');
    const webSocketDiagnostics: string[] = [];
    platformPage.on('websocket', (socket) => {
      webSocketDiagnostics.push(`created: ${socket.url()}`);
      socket.on('socketerror', (message) => webSocketDiagnostics.push(`error: ${message}`));
      socket.on('close', () => webSocketDiagnostics.push('close'));
      socket.on('framereceived', () => webSocketDiagnostics.push('message'));
    });
    try {
      await expect(openSocket(platformPage, `ws://ws-platform.example:${portOf(web)}/socket`))
        .resolves.toBe('message');
    } catch (error) {
      throw new Error(JSON.stringify({
        pageUrl: platformPage.url(),
        routing: await kernel.inspectTabNetworkRouting(first.id, platformPage),
        wsTargets: firstProxy.targets.filter((target) => target.startsWith('ws-')),
        recentTargets: firstProxy.targets.slice(-12),
        webSocketUpgrades,
        webSocketDiagnostics,
        wsResponses: firstProxy.responses.filter((response) => response.startsWith('ws-')),
      }), { cause: error });
    }
    expect(targetCount(firstProxy, 'ws-platform.example')).toBeGreaterThan(wsBefore);
    const wsAfterPlatform = targetCount(firstProxy, 'ws-platform.example');
    await directPage.goto(url('ordinary.example', '/ws-direct'), { waitUntil: 'domcontentloaded' });
    await expect(openSocket(directPage, `ws://ws-direct.example:${portOf(web)}/socket`))
      .resolves.toBe('message');
    expect(targetCount(firstProxy, 'ws-platform.example')).toBe(wsAfterPlatform);
    expect(targetCount(firstProxy, 'ws-direct.example')).toBeGreaterThan(0);

    // 原生控制可见；错误授权不能读取或修改路由。
    await directPage.bringToFront();
    expect((await kernel.inspectTabNetworkRouting(first.id, directPage))
      .controlVisible).toBe(expectedProxiedControlVisible);
    const invalid = await createNativeTabNetworkRouter(directPage, 'invalid-authorization');
    await expect(invalid.inspect()).rejects.toThrow();
    await invalid.close();
  }, 90000);

  it('启动 IP 首页在首次请求前强制使用环境代理', async () => {
    const context = kernel.getAutomationContext(first.id);
    const before = targetCount(firstProxy, 'startup-ip.example');
    const failures = await openStartupPages(
      context,
      [url('startup-ip.example', '/startup-ip-check')],
      {
        forceInitialNavigation: true,
        beforeNavigate: async (page) => {
          await kernel.setTabProxyMode(first.id, page, 'proxy');
        },
      },
    );
    expect(failures).toEqual([]);
    expect(targetCount(firstProxy, 'startup-ip.example')).toBeGreaterThan(before);
    expect(await kernel.inspectTabNetworkRouting(first.id, context.pages()[0]!)).toMatchObject({
      mode: 'proxy', route: 'proxy',
    });
  }, 30000);

  it('多个 Chromium 实例按各自环境和 Tab 隔离，不串用观察代理', async () => {
    const firstContext = kernel.getAutomationContext(first.id);
    // 停止上一组页面的 favicon/长连接，避免把后台流量误判为实例串台。
    await Promise.all(firstContext.pages().map((page) => page.close()));
    const firstPage = await firstContext.newPage();
    const secondContext = kernel.getAutomationContext(second.id);
    const secondPage = secondContext.pages()[0] ?? await secondContext.newPage();
    const firstBefore = targetCount(firstProxy, 'first-instance.example');
    const secondBefore = targetCount(secondProxy, 'second-instance.tiktok.com');

    await secondPage.goto(url('second-instance.tiktok.com', '/second-instance'), { waitUntil: 'domcontentloaded' });
    expect(targetCount(secondProxy, 'second-instance.tiktok.com')).toBeGreaterThan(secondBefore);
    expect(targetCount(firstProxy, 'second-instance.tiktok.com')).toBe(0);

    const secondConnections = targetCount(secondProxy, 'second-instance.tiktok.com');
    await expect(kernel.setTabProxyMode(second.id, secondPage, 'direct')).rejects.toMatchObject({
      code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
    });
    const secondDirectBefore = targetCount(secondProxy, 'second-direct.tiktok.com');
    await secondPage.goto(url('second-direct.tiktok.com', '/second-direct'), { waitUntil: 'domcontentloaded' });
    expect(targetCount(secondProxy, 'second-instance.tiktok.com')).toBe(secondConnections);
    expect(targetCount(secondProxy, 'second-direct.tiktok.com')).toBeGreaterThan(secondDirectBefore);
    expect(targetCount(firstProxy, 'second-direct.tiktok.com')).toBe(0);

    await kernel.setTabProxyMode(first.id, firstPage, 'proxy');
    await firstPage.goto(url('first-instance.example', '/first-forced'), { waitUntil: 'domcontentloaded' });
    const firstRouting = await kernel.inspectTabNetworkRouting(first.id, firstPage);
    expect(targetCount(firstProxy, 'first-instance.example'), JSON.stringify({ firstRouting, requests: requests.slice(-6) }))
      .toBeGreaterThan(firstBefore);
    expect(targetCount(secondProxy, 'second-instance.tiktok.com')).toBe(secondConnections);
    expect(targetCount(secondProxy, 'first-instance.example')).toBe(0);
  }, 45000);

  it('ServiceWorker 与 SharedWorker 无唯一 Tab，只按目标域名路由', async () => {
    const context = kernel.getAutomationContext(first.id);
    for (const scenario of [
      {
        kind: 'ServiceWorker',
        fetch: fetchWithServiceWorker,
        platform: 'service-platform.tiktok.com',
        ordinary: 'service-ordinary.example',
        platformOrdinary: 'service-platform-ordinary.example',
      },
      {
        kind: 'SharedWorker',
        fetch: fetchWithSharedWorker,
        platform: 'shared-platform.tiktok.com',
        ordinary: 'shared-ordinary.example',
        platformOrdinary: 'shared-platform-ordinary.example',
      },
    ].reverse()) {
      const ordinaryPage = await context.newPage();
      const platformPage = await context.newPage();
      await ordinaryPage.goto(url('worker-page.example', `/${scenario.kind}-ordinary-owner`), {
        waitUntil: 'domcontentloaded',
      });
      await platformPage.goto(url('worker-platform-page.tiktok.com', `/${scenario.kind}-platform-owner`), {
        waitUntil: 'domcontentloaded',
      });

      const platformBefore = targetCount(firstProxy, scenario.platform);
      await expect(scenario.fetch(ordinaryPage, url(scenario.platform, '/platform-request')))
        .resolves.toContain(scenario.platform);
      expect(targetCount(firstProxy, scenario.platform), scenario.kind).toBeGreaterThan(platformBefore);

      const ordinaryBefore = targetCount(firstProxy, scenario.ordinary);
      await expect(scenario.fetch(ordinaryPage, url(scenario.ordinary, '/ordinary-request')))
        .resolves.toContain(scenario.ordinary);
      expect(targetCount(firstProxy, scenario.ordinary), JSON.stringify({
        kind: scenario.kind,
        requests: requests.filter((request) => request.host === scenario.ordinary),
        responses: firstProxy.responses.filter((entry) => entry.startsWith(`${scenario.ordinary}:`)),
      })).toBeGreaterThan(ordinaryBefore);

      const platformOrdinaryBefore = targetCount(firstProxy, scenario.platformOrdinary);
      await expect(scenario.fetch(platformPage, url(scenario.platformOrdinary, '/shared-ordinary-request')))
        .resolves.toContain(scenario.platformOrdinary);
      expect(targetCount(firstProxy, scenario.platformOrdinary), scenario.kind)
        .toBeGreaterThan(platformOrdinaryBefore);
      await Promise.all([ordinaryPage.close(), platformPage.close()]);
    }
  }, 60000);

  it('未配置代理的环境保留普通站 auto 直连与显式 direct', async () => {
    const context = kernel.getAutomationContext(unproxied.id);
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(url('unproxied.example', '/unproxied-auto'), { waitUntil: 'domcontentloaded' });
    expect(await kernel.inspectTabNetworkRouting(unproxied.id, page)).toMatchObject({
      mode: 'auto', route: 'direct', platformTab: false, controlVisible: true,
    });

    const direct = await kernel.setTabProxyMode(unproxied.id, page, 'direct');
    expect(direct).toMatchObject({ mode: 'direct', route: 'direct' });
    await page.goto(url('ordinary-navigation.example', '/unproxied-direct'), {
      waitUntil: 'domcontentloaded',
    });
    expect(await kernel.inspectTabNetworkRouting(unproxied.id, page)).toMatchObject({
      mode: 'direct', route: 'direct', platformTab: false,
    });
    await kernel.setTabProxyMode(unproxied.id, page, 'auto');
  }, 30000);
});
