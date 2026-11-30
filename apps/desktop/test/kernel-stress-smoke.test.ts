import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import {
  createConnection,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const INSTANCE_COUNT = Number(process.env.SHADOWEDGE_STRESS_INSTANCES ?? 8);
const CYCLES = Number(process.env.SHADOWEDGE_STRESS_CYCLES ?? 3);
const HOST = 'shared-stress.tiktok.com';

interface ObservedProxy {
  server: NetServer;
  targets: string[];
  owners: string[];
}

function portOf(server: HttpServer | NetServer): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务尚未监听');
  return address.port;
}

function listen(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function makeProfile(dir: string, index: number): BrowserProfile {
  const now = new Date().toISOString();
  const id = `stress-${index}`;
  return {
    id,
    orgId: 'local',
    name: id,
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({
      seed: `t70-${id}`,
      platform: 'host',
      catalogVersion: CURRENT_CATALOG_VERSION,
    }),
    proxyId: id,
    ownerId: 'local-user',
    sharedWith: [],
    storage: { userDataDir: join(dir, id), remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

/** 所有实例使用同一目标域名；代理解析业务头，以识别同域名请求是否串用其他实例的隧道。 */
function observingProxy(targetPort: () => number, sockets: Set<Socket>): ObservedProxy {
  const targets: string[] = [];
  const owners: string[] = [];
  const server = createNetServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    let input = Buffer.alloc(0);
    const inspect = (chunk: Buffer): void => {
      const match = /\r\nx-stress-owner:\s*([^\r\n]+)/i.exec(chunk.toString('latin1'));
      if (match?.[1]) owners.push(match[1]);
    };
    client.on('data', inspect);
    const onData = (chunk: Buffer): void => {
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const header = input.subarray(0, end).toString('latin1');
      const target = header.split(' ')[1] ?? '';
      if (!header.startsWith('CONNECT ')) {
        client.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
        return;
      }
      targets.push(target);
      const upstream = createConnection(targetPort(), '127.0.0.1');
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        const remainder = input.subarray(end + 4);
        if (remainder.length) upstream.write(remainder);
        client.pipe(upstream).pipe(client);
      });
    };
    client.on('data', onData);
  });
  return { server, targets, owners };
}

describe.skipIf(!SMOKE)('T70 多 Chromium 实例压力与隔离', () => {
  let dir: string;
  let web: HttpServer;
  let kernel: BrowserKernel;
  let profiles: BrowserProfile[];
  let proxies: ObservedProxy[];
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    if (!Number.isInteger(INSTANCE_COUNT) || INSTANCE_COUNT < 2 || INSTANCE_COUNT > 16) {
      throw new Error('SHADOWEDGE_STRESS_INSTANCES 必须是 2～16 的整数');
    }
    if (!Number.isInteger(CYCLES) || CYCLES < 1 || CYCLES > 10) {
      throw new Error('SHADOWEDGE_STRESS_CYCLES 必须是 1～10 的整数');
    }
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-t70-stress-'));
    web = createHttpServer((request, response) => {
      if (request.method === 'OPTIONS') {
        response
          .writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET,POST,OPTIONS',
            'access-control-allow-headers': 'content-type,x-stress-owner',
          })
          .end();
        return;
      }
      const owner = request.headers['x-stress-owner'] ?? '';
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(
        JSON.stringify({
          owner,
          cookie: request.headers.cookie ?? '',
          path: request.url ?? '/',
        }),
      );
    });
    web.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
    });
    await listen(web);

    profiles = Array.from({ length: INSTANCE_COUNT }, (_, index) => makeProfile(dir, index));
    proxies = profiles.map(() => observingProxy(() => portOf(web), sockets));
    await Promise.all(proxies.map((proxy) => listen(proxy.server)));
    const proxyById = new Map(
      profiles.map((profile, index) => [profile.proxyId!, proxies[index]!]),
    );
    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (_profileId, proxyId) => {
        const proxy = proxyById.get(proxyId);
        if (!proxy) throw new Error('未知压力测试代理');
        return { protocol: 'http', host: '127.0.0.1', port: portOf(proxy.server) };
      },
    });
  });

  afterAll(async () => {
    if (kernel) {
      const running = await kernel.listRunning();
      await Promise.all(running.map((id) => kernel.close(id).catch(() => undefined)));
    }
    for (const socket of sockets) socket.destroy();
    for (const server of [web, ...(proxies ?? []).map((proxy) => proxy.server)]) {
      if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it(`${INSTANCE_COUNT} 实例 × ${CYCLES} 轮同域名代理、存储与指纹不串台`, async () => {
    const extraArgs = [
      `--host-resolver-rules=MAP ${HOST} 127.0.0.1`,
      '--proxy-bypass-list=<-loopback>',
      '--disable-features=LocalNetworkAccessChecks',
    ];
    const url = `http://${HOST}:${portOf(web)}/identity`;

    for (let cycle = 0; cycle < CYCLES; cycle += 1) {
      await Promise.all(
        profiles.map((profile) =>
          kernel.launch(profile, {
            profileId: profile.id,
            extraArgs,
          }),
        ),
      );
      expect(await kernel.listRunning()).toHaveLength(INSTANCE_COUNT);

      await Promise.all(
        profiles.map(async (profile, index) => {
          const owner = `${profile.id}-owner`;
          const context = kernel.getAutomationContext(profile.id);
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(url, { waitUntil: 'domcontentloaded' });
          const state = await page.evaluate(
            ({ expectedOwner, currentCycle }) => {
              const previousCycle = localStorage.getItem('stress-cycle');
              localStorage.setItem('stress-owner', expectedOwner);
              localStorage.setItem('stress-cycle', String(currentCycle));
              document.cookie = `stress-owner=${expectedOwner}; path=/`;
              return {
                previousCycle,
                storedOwner: localStorage.getItem('stress-owner'),
                userAgent: navigator.userAgent,
              };
            },
            { expectedOwner: owner, currentCycle: cycle },
          );
          expect(state.storedOwner).toBe(owner);
          expect(state.userAgent).toBe(profile.fingerprint.userAgent);
          expect(state.previousCycle).toBe(cycle === 0 ? null : String(cycle - 1));

          const result = await page.evaluate(
            async ({ expectedOwner, currentCycle }) => {
              const response = await fetch('/identity', {
                method: 'POST',
                headers: { 'content-type': 'text/plain', 'x-stress-owner': expectedOwner },
                body: `${expectedOwner}:${currentCycle}`,
              });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              return response.json() as Promise<{ owner: string; cookie: string }>;
            },
            { expectedOwner: owner, currentCycle: cycle },
          );
          expect(result.owner).toBe(owner);
          expect(result.cookie).toContain(`stress-owner=${owner}`);
          expect(
            proxies[index]!.owners.filter((item) => item === owner).length,
          ).toBeGreaterThanOrEqual(cycle + 1);
        }),
      );

      await Promise.all(profiles.map((profile) => kernel.close(profile.id)));
      expect(await kernel.listRunning()).toHaveLength(0);
    }

    for (const [index, proxy] of proxies.entries()) {
      expect(proxy.owners.length).toBeGreaterThanOrEqual(CYCLES);
      expect(new Set(proxy.owners)).toEqual(new Set([`${profiles[index]!.id}-owner`]));
      expect(proxy.targets.some((target) => target.startsWith(`${HOST}:`))).toBe(true);
      // 固定安全预检与业务请求分开核算；同域名业务隧道不允许混入其他目标。
      const businessTargets = proxy.targets.filter(
        (target) => !target.startsWith('www.google.com:'),
      );
      expect(businessTargets.every((target) => target.startsWith(`${HOST}:`))).toBe(true);
    }
  }, 300000);
});
