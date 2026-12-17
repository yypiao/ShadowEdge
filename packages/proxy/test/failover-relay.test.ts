import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProfileProxyStatus, ProxyResourceRoute } from '@shadowedge/core';
import { startFailoverRelay, type FailoverRelayHandle, type FailoverRelayOptions } from '../src/failover-relay.js';

const openSockets = new Set<Socket>();
function track(server: Server): Server {
  server.on('connection', (socket) => {
    // 断流用例会主动重置对端；测试桩必须消费对应 error，避免污染整个 Vitest 进程。
    socket.on('error', () => undefined);
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  });
  return server;
}

interface ProxyServer {
  server: Server;
  targets: string[];
  requests: string[];
  port(): number;
  setMode(mode: ProxyMode): void;
  releaseDelayed(): void;
}

type ProxyMode = 'allow' | 'deny-video' | 'deny-all' | 'auth-error' | 'drop-after-connect' | 'delayed-deny-video';

function webServer(onRequest?: () => void): Server {
  return track(createServer((socket) => {
    let input = '';
    socket.on('data', (chunk) => {
      input += chunk.toString();
      if (!input.includes('\r\n\r\n')) return;
      onRequest?.();
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
    });
  }));
}

function httpProxy(
  mode: ProxyMode,
  dial: (port: number) => Socket,
): ProxyServer {
  let currentMode = mode;
  const targets: string[] = [];
  const requests: string[] = [];
  const delayed: Array<() => void> = [];
  const server = track(createServer((client) => {
    let head = '';
    const onData = (chunk: Buffer): void => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      client.off('data', onData);
      const target = head.split(' ')[1] ?? '';
      targets.push(target);
      if (currentMode === 'delayed-deny-video' && target.startsWith('video.test:')) {
        delayed.push(() => client.end('HTTP/1.1 503 Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
        return;
      }
      const deny = currentMode === 'deny-all' || currentMode === 'auth-error' ||
        (currentMode === 'deny-video' && target.startsWith('video.test:'));
      if (deny) {
        client.end(`HTTP/1.1 ${currentMode === 'auth-error' ? '407' : '503'} Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
        return;
      }
      const port = Number(target.split(':').at(-1));
      const upstream = dial(port);
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        client.pipe(upstream).pipe(client);
        if (currentMode === 'drop-after-connect') {
          client.once('data', () => { upstream.destroy(); client.destroy(); });
        }
      });
      upstream.once('error', () => client.destroy());
    };
    client.on('data', onData);
    client.on('data', (chunk) => requests.push(chunk.toString('latin1')));
  }));
  return {
    server, targets, requests,
    port: () => (server.address() as { port: number }).port,
    setMode: (next) => { currentMode = next; },
    releaseDelayed: () => { for (const release of delayed.splice(0)) release(); },
  };
}

function request(port: number, host: string, targetPort: number, method = 'GET'): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1');
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('relay timeout')); }, 3000);
    let buffer = '';
    let connected = false;
    socket.once('connect', () => socket.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      if (!connected && buffer.includes('\r\n\r\n')) {
        connected = true;
        if (!buffer.startsWith('HTTP/1.1 200')) {
          clearTimeout(timer); resolve(buffer); socket.destroy(); return;
        }
        buffer = '';
        socket.write(`${method} / HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody`);
      } else if (connected && buffer.endsWith('ok')) {
        clearTimeout(timer); resolve(buffer); socket.destroy();
      }
    });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    socket.once('close', () => { clearTimeout(timer); reject(new Error('relay socket closed')); });
  });
}

function openTunnel(port: number, host: string, targetPort: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1');
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('tunnel timeout')); }, 3000);
    let buffer = '';
    socket.once('connect', () => socket.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      if (!buffer.includes('\r\n\r\n')) return;
      clearTimeout(timer);
      socket.off('data', onData);
      if (buffer.startsWith('HTTP/1.1 200')) resolve(socket);
      else { socket.destroy(); reject(new Error('tunnel was not established')); }
    };
    socket.on('data', onData);
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

function plainHttpRequest(port: number, host: string, targetPort: number, method: 'GET' | 'POST' = 'GET'): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1');
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('plain HTTP timeout')); }, 3000);
    let buffer = '';
    socket.once('connect', () => socket.write(
      `${method} http://${host}:${targetPort}/ HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody`,
    ));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      if (buffer.endsWith('ok')) {
        clearTimeout(timer);
        resolve(buffer);
        socket.destroy();
      }
    });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    socket.once('close', () => {
      clearTimeout(timer);
      if (buffer) resolve(buffer);
      else reject(new Error('relay socket closed'));
    });
  });
}

const cleanup: Array<Server | FailoverRelayHandle> = [];
const listen = (server: Server): Promise<void> => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const portOf = (server: Server): number => (server.address() as { port: number }).port;
afterEach(async () => {
  vi.useRealTimers();
  for (const socket of openSockets) socket.destroy();
  openSockets.clear();
  for (const item of cleanup.splice(0)) {
    if ('port' in item) await item.close();
    else await new Promise<void>((resolve) => item.close(() => resolve()));
  }
});

let profileSequence = 0;
async function setup(
  mode: ProxyMode = 'deny-video',
  backupMode: ProxyMode = 'allow',
  options: Partial<FailoverRelayOptions> = {},
) {
  const web = webServer();
  cleanup.push(web);
  await listen(web);
  const dial = () => netConnect(portOf(web), '127.0.0.1');
  const primary = httpProxy(mode, dial);
  const backup = httpProxy(backupMode, dial);
  cleanup.push(primary.server, backup.server);
  await Promise.all([listen(primary.server), listen(backup.server)]);
  const events: ProfileProxyStatus[] = [];
  const relay = await startFailoverRelay(
    { protocol: 'http', host: '127.0.0.1', port: primary.port() },
    {
      profileId: `profile-${++profileSequence}`, primaryProxyId: 'primary', backupProxyId: 'backup',
      backup: { proxy: { protocol: 'http', host: '127.0.0.1', port: backup.port() } },
      timeoutMs: 1500,
      ...options,
      onStatus: (status) => events.push(status),
    },
  );
  cleanup.push(relay);
  return { web, primary, backup, relay, events };
}

describe('主备代理自动故障分流', () => {
  it('直连主线路失败时可切换到备用代理', async () => {
    const web = webServer();
    cleanup.push(web);
    await listen(web);
    const backup = httpProxy('allow', () => netConnect(portOf(web), '127.0.0.1'));
    cleanup.push(backup.server);
    await listen(backup.server);
    const relay = await startFailoverRelay(undefined, {
      profileId: 'direct-primary',
      backupProxyId: 'backup',
      backup: { proxy: { protocol: 'http', host: '127.0.0.1', port: backup.port() } },
      timeoutMs: 1500,
    });
    cleanup.push(relay);

    const targetPort = portOf(web);
    expect(await request(relay.port, 'missing.invalid', targetPort)).toContain('ok');
    expect(backup.targets).toEqual([`missing.invalid:${targetPort}`]);
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup' });
  });

  it('只统计成功建立的主备新隧道，失败的主代理尝试不计入', async () => {
    const { relay, web } = await setup('deny-video');
    const targetPort = portOf(web);

    expect(relay.getStatus().connectionStats).toEqual({ primary: 0, backup: 0 });
    expect(await request(relay.port, 'video.test', targetPort)).toContain('ok');
    expect(relay.getStatus().connectionStats).toEqual({ primary: 0, backup: 1 });

    expect(await request(relay.port, 'primary.test', targetPort)).toContain('ok');
    expect(relay.getStatus().connectionStats).toEqual({ primary: 1, backup: 1 });
  });

  it('主代理和备用代理分别经过各自的固定前置链路', async () => {
    const web = webServer();
    cleanup.push(web);
    await listen(web);
    const primary = httpProxy('deny-video', () => netConnect(portOf(web), '127.0.0.1'));
    const backup = httpProxy('allow', () => netConnect(portOf(web), '127.0.0.1'));
    cleanup.push(primary.server, backup.server);
    await Promise.all([listen(primary.server), listen(backup.server)]);
    const primaryUpstream = httpProxy('allow', () => netConnect(primary.port(), '127.0.0.1'));
    const backupUpstream = httpProxy('allow', () => netConnect(backup.port(), '127.0.0.1'));
    cleanup.push(primaryUpstream.server, backupUpstream.server);
    await Promise.all([listen(primaryUpstream.server), listen(backupUpstream.server)]);

    const relay = await startFailoverRelay(
      { protocol: 'http', host: '127.0.0.1', port: primary.port() },
      {
        profileId: `profile-${++profileSequence}`, primaryProxyId: 'primary', backupProxyId: 'backup',
        upstream: { protocol: 'http', host: '127.0.0.1', port: primaryUpstream.port() },
        backup: {
          proxy: { protocol: 'http', host: '127.0.0.1', port: backup.port() },
          upstream: { protocol: 'http', host: '127.0.0.1', port: backupUpstream.port() },
        },
        timeoutMs: 1500,
      },
    );
    cleanup.push(relay);

    expect(await request(relay.port, 'seller.test', portOf(web))).toContain('ok');
    expect(await request(relay.port, 'video.test', portOf(web))).toContain('ok');
    expect(primaryUpstream.targets).toEqual([`127.0.0.1:${primary.port()}`, `127.0.0.1:${primary.port()}`]);
    expect(backupUpstream.targets).toEqual([`127.0.0.1:${backup.port()}`]);
    expect(primary.targets).toEqual([`seller.test:${portOf(web)}`, `video.test:${portOf(web)}`]);
    expect(backup.targets).toEqual([`video.test:${portOf(web)}`]);
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
  });

  it('仅临时备用失败主机，其他主机和第二环境不受影响', async () => {
    const first = await setup();
    const port = portOf(first.web);
    expect(await request(first.relay.port, 'seller.test', port)).toContain('ok');
    expect(await request(first.relay.port, 'video.test', port, 'POST')).toContain('ok');
    expect(await request(first.relay.port, 'video.test', port)).toContain('ok');
    expect(first.primary.targets).toEqual([`seller.test:${port}`, `video.test:${port}`]);
    expect(first.backup.targets).toEqual([`video.test:${port}`, `video.test:${port}`]);
    expect(first.relay.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
    expect(first.relay.getStatus().routes[0]).toMatchObject({ host: 'video.test', scope: 'host', active: 'backup' });

    const second = await setup();
    expect(await request(second.relay.port, 'video.test', portOf(second.web))).toContain('ok');
    expect(second.primary.targets).toEqual([`video.test:${portOf(second.web)}`]);
    first.relay.updateBackupExit('203.0.113.8', new Date().toISOString());
    expect(first.relay.getStatus().routes[0]?.backupExitIp).toBe('203.0.113.8');
  });

  it('单次 TCP 抖动只备用当前主机，连续失败才进行环境级备用', async () => {
    const { relay, web, primary } = await setup('allow', 'allow', { globalFailover: true });
    await new Promise<void>((resolve) => primary.server.close(() => resolve()));
    const port = portOf(web);
    expect(await request(relay.port, 'seller.test', port)).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
    expect(relay.getStatus().routes[0]).toMatchObject({
      scope: 'host', host: 'seller.test', reason: 'PRIMARY_PROXY_CONNECT_FAILED',
    });
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    expect(await request(relay.port, 'image.test', port)).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'backup', switchedHostCount: 0 });
    expect(relay.getStatus().routes[0]).toMatchObject({
      scope: 'profile', reason: 'PRIMARY_PROXY_CONNECT_FAILED',
    });
  });

  it('默认不执行全局故障检查，TCP 失败只影响当前主机', async () => {
    const checkPrimary = vi.fn(async () => true);
    const { relay, web, primary } = await setup('allow', 'allow', { checkPrimary });
    await new Promise<void>((resolve) => primary.server.close(() => resolve()));
    expect(await request(relay.port, 'seller.test', portOf(web))).toContain('ok');
    for (let flush = 0; flush < 8; flush += 1) await Promise.resolve();
    expect(checkPrimary).not.toHaveBeenCalled();
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
  });

  it('默认多个主机失败也只保留各自临时备用，不合并成整个环境备用', async () => {
    const { relay, web } = await setup('deny-all', 'allow', { checkPrimary: async () => false });
    const port = portOf(web);
    expect(await request(relay.port, 'one.test', port)).toContain('ok');
    expect(await request(relay.port, 'two.test', port)).toContain('ok');
    expect(await request(relay.port, 'three.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    expect(relay.getStatus().routes).toHaveLength(3);
    expect(relay.getStatus().routes.every((route) => route.kind === 'temporary-host')).toBe(true);
  });

  it('默认两秒后半开，同一主机连续三次主链路成功才撤销备用', async () => {
    vi.useFakeTimers();
    const { relay, web, primary, backup } = await setup('deny-video');
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    const route = relay.getStatus().routes[0];
    expect(route).toMatchObject({ kind: 'temporary-host', active: 'backup' });
    expect(Date.parse(route!.retryPrimaryAt!) - Date.now()).toBe(2000);

    primary.setMode('allow');
    await vi.advanceTimersByTimeAsync(2001);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    // 半开成功后的连续探测不再等待冷却，快速确认主链路稳定。
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
    expect(primary.targets).toHaveLength(4);
    expect(backup.targets).toHaveLength(1);
  });

  it('回切前主代理再次失败会清零连续成功次数', async () => {
    const { relay, web, primary, backup } = await setup('deny-video', 'allow', {
      timing: { hostCooldownsMs: [0] },
    });
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');

    primary.setMode('allow');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');

    primary.setMode('deny-video');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');

    primary.setMode('allow');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
    expect(primary.targets).toHaveLength(6);
    expect(backup.targets).toHaveLength(2);
  });

  it('兼容的全局恢复路径每两秒探测，连续三次成功才回切', async () => {
    vi.useFakeTimers();
    let healthy = false;
    const { relay, web } = await setup('deny-all', 'allow', {
      checkPrimary: async () => healthy,
      globalFailover: true,
    });
    for (const host of ['one.test', 'two.test', 'three.test']) {
      expect(await request(relay.port, host, portOf(web))).toContain('ok');
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(relay.getStatus().active).toBe('backup');

    healthy = true;
    for (const successes of [1, 2]) {
      await vi.advanceTimersByTimeAsync(2001);
      expect(relay.getStatus()).toMatchObject({
        active: 'backup',
        primaryRecovery: { consecutiveSuccesses: successes },
      });
    }
    await vi.advanceTimersByTimeAsync(2001);
    expect(relay.getStatus()).toMatchObject({ active: 'primary', primaryRecovery: undefined, routes: [] });
  });

  it('默认重复失败也不会自动学习固定备用规则', async () => {
    const learned = vi.fn();
    const { relay, web } = await setup('deny-video', 'allow', {
      checkPrimary: async () => true,
      onResourceRouteLearned: learned,
      timing: { hostCooldownsMs: [0] },
    });
    const port = portOf(web);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(await request(relay.port, 'video.test', port)).toContain('ok');
    }
    expect(learned).not.toHaveBeenCalled();
    expect(relay.getStatus().routes).toHaveLength(1);
    expect(relay.getStatus().routes[0]).toMatchObject({ kind: 'temporary-host', pinnedForSession: false });
  });

  it('TCP 失败且实时完整链路也不健康时确认全局故障', async () => {
    const { relay, web, primary } = await setup('allow', 'allow', { checkPrimary: async () => false, globalFailover: true });
    await new Promise<void>((resolve) => primary.server.close(() => resolve()));
    expect(await request(relay.port, 'seller.test', portOf(web))).toContain('ok');
    for (let flush = 0; flush < 8; flush += 1) await Promise.resolve();
    expect(relay.getStatus()).toMatchObject({ active: 'backup' });
    expect(relay.getStatus().routes[0]).toMatchObject({
      scope: 'profile', reason: 'PRIMARY_PROXY_CONNECT_FAILED',
    });
  });

  it('主代理恢复后冷却期不即时换路，新主机才继续尝试主代理', async () => {
    const { relay, web, primary, backup } = await setup('deny-video');
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    primary.setMode('allow');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(await request(relay.port, 'seller.test', port)).toContain('ok');
    expect(primary.targets).toEqual([`video.test:${port}`, `seller.test:${port}`]);
    expect(backup.targets).toEqual([`video.test:${port}`, `video.test:${port}`]);
  });

  it('明确切回后仅新连接使用主代理，既有备用连接继续传流且不被重放', async () => {
    const { relay, web, primary, backup, events } = await setup('deny-video');
    const port = portOf(web);
    const existing = await openTunnel(relay.port, 'video.test', port);
    relay.updateBackupExit('203.0.113.8', new Date().toISOString());
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup', backupExitStatus: 'verified' });

    primary.setMode('allow');
    expect(relay.restorePrimary()).toMatchObject({
      active: 'primary', switchedHostCount: 0, routes: [], backupExitStatus: undefined,
    });
    relay.updateBackupExit('203.0.113.99', new Date().toISOString());
    relay.updateBackupExitStatus('retry-scheduled');
    expect(relay.getStatus()).toMatchObject({ active: 'primary', backupExitStatus: undefined });

    const oldResponse = new Promise<string>((resolve, reject) => {
      let buffer = '';
      existing.on('data', (chunk) => {
        buffer += chunk.toString('latin1');
        if (buffer.endsWith('ok')) resolve(buffer);
      });
      existing.once('error', reject);
    });
    existing.write('GET / HTTP/1.1\r\nHost: video.test\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody');
    expect(await oldResponse).toContain('ok');
    expect(await request(relay.port, 'video.test', port, 'POST')).toContain('ok');
    expect(primary.targets).toEqual([`video.test:${port}`, `video.test:${port}`]);
    expect(backup.targets).toEqual([`video.test:${port}`]);
    expect(backup.requests.join('').match(/body/g)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ active: 'primary', routes: [] });
    existing.destroy();
  });

  it('切回前已在途的旧建连晚完成时，不得覆盖新的主路由状态', async () => {
    const { relay, web, primary, backup } = await setup('delayed-deny-video');
    const port = portOf(web);
    const oldRequest = request(relay.port, 'video.test', port);
    await expect.poll(() => primary.targets.length).toBe(1);
    relay.restorePrimary();
    primary.setMode('allow');
    const newRequest = request(relay.port, 'video.test', port);
    primary.releaseDelayed();
    expect(await oldRequest).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });

    expect(await newRequest).toContain('ok');
    expect(primary.targets).toHaveLength(2);
    expect(backup.targets).toHaveLength(1);
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
  });

  it('切回前已在途的旧备用连接晚失败时，不得写入不可用状态', async () => {
    const { relay, web, primary, backup } = await setup('deny-video');
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    backup.setMode('delayed-deny-video');
    const oldBackupRequest = request(relay.port, 'video.test', port);
    await expect.poll(() => backup.targets.length).toBe(2);

    primary.setMode('allow');
    relay.restorePrimary();
    backup.releaseDelayed();
    expect(await oldBackupRequest).toContain('502');
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(primary.targets).toHaveLength(2);
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
  });

  it('CDP 在途请求只可按发起世代上报，旧请求失败不改变切回后的主路由', async () => {
    const { relay } = await setup('allow');
    const target = { host: 'video.test', port: 443, scheme: 'https' as const };
    const oldGeneration = relay.getDecisionGeneration();
    relay.restorePrimary();
    relay.reportPrimaryStreamFailure(target, oldGeneration);
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
    relay.reportPrimaryStreamFailure(target, relay.getDecisionGeneration());
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
  });

  it('主备均失败的临时决策也可在明确切回后恢复，无需重启中继', async () => {
    const { relay, web, primary, backup } = await setup('deny-all', 'deny-all');
    const port = portOf(web);
    expect(await request(relay.port, 'seller.test', port)).toContain('502');
    expect(relay.getStatus().active).toBe('unavailable');
    primary.setMode('allow');
    backup.setMode('allow');
    relay.restorePrimary();
    expect(await request(relay.port, 'seller.test', port)).toContain('ok');
    expect(primary.targets).toHaveLength(2);
    expect(backup.targets).toHaveLength(1);
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
  });

  it('同主机并发只执行一次主到备决策，每个连接仍使用独立隧道', async () => {
    const { relay, web, primary, backup } = await setup('deny-video');
    const port = portOf(web);
    const responses = await Promise.all(Array.from({ length: 20 }, () => request(relay.port, 'video.test', port)));
    expect(responses.every((response) => response.includes('ok'))).toBe(true);
    expect(primary.targets).toEqual([`video.test:${port}`]);
    expect(backup.targets).toHaveLength(20);
    expect(relay.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
  });

  it('主备同时失败时并发调用共享失败决策，不形成备用重试风暴', async () => {
    const { relay, web, primary, backup } = await setup('deny-all', 'deny-all');
    const port = portOf(web);
    const responses = await Promise.all(Array.from({ length: 12 }, () => request(relay.port, 'seller.test', port)));
    expect(responses.every((response) => response.includes('502'))).toBe(true);
    expect(primary.targets).toHaveLength(1);
    expect(backup.targets).toHaveLength(1);
  });

  it('主备失败在冷却期保持失败，下一会话重新决策并可恢复', async () => {
    const { relay, web, primary, backup } = await setup('deny-all', 'deny-all');
    const port = portOf(web);
    expect(await request(relay.port, 'seller.test', port)).toContain('502');
    expect(relay.getStatus().active).toBe('unavailable');
    backup.setMode('allow');
    expect(await request(relay.port, 'seller.test', port)).toContain('502');
    expect(primary.targets).toHaveLength(1);
    expect(backup.targets).toHaveLength(1);
    expect(relay.getStatus().routes[0]).toMatchObject({ active: 'unavailable', pinnedForSession: false, kind: 'temporary-host' });

    await relay.close();
    const nextSession = await startFailoverRelay(
      { protocol: 'http', host: '127.0.0.1', port: primary.port() },
      {
        profileId: `profile-${++profileSequence}`, primaryProxyId: 'primary', backupProxyId: 'backup',
        backup: { proxy: { protocol: 'http', host: '127.0.0.1', port: backup.port() } },
        timeoutMs: 1500,
      },
    );
    cleanup.push(nextSession);
    expect(await request(nextSession.port, 'seller.test', port)).toContain('ok');
    expect(primary.targets).toHaveLength(2);
    expect(backup.targets).toHaveLength(2);
    expect(nextSession.getStatus()).toMatchObject({ active: 'partial-backup', switchedHostCount: 1 });
    expect(nextSession.getStatus().routes[0]).toMatchObject({ active: 'backup', pinnedForSession: false });
  });

  it('代理认证失败才进行环境级备用', async () => {
    const { relay, web } = await setup('auth-error', 'allow', { globalFailover: true });
    expect(await request(relay.port, 'seller.test', portOf(web))).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'backup' });
    expect(relay.getStatus().routes[0]).toMatchObject({ scope: 'profile', reason: 'PRIMARY_PROXY_AUTH_FAILED' });
  });

  it('路由键按可注册域名和端口合并子域名及 scheme，并支持 IPv6 authority', async () => {
    const { relay, web, primary, backup } = await setup('deny-all');
    const port = portOf(web);
    expect(await request(relay.port, 'Example.COM.', port)).toContain('ok');
    expect(await request(relay.port, 'example.com', port)).toContain('ok');
    expect(await plainHttpRequest(relay.port, 'example.com', port)).toContain('ok');
    expect(await request(relay.port, 'xn--bcher-kva.test.', port)).toContain('ok');
    expect(await request(relay.port, 'xn--bcher-kva.test', port)).toContain('ok');
    expect(await request(relay.port, '[2001:DB8::1]', port)).toContain('ok');
    expect(await request(relay.port, '[2001:db8::1]', port)).toContain('ok');

    expect(primary.targets).toEqual([
      `Example.COM.:${port}`, `xn--bcher-kva.test.:${port}`, `[2001:DB8::1]:${port}`,
    ]);
    expect(backup.targets).toHaveLength(7);
    expect(relay.getStatus().routes.map((route) => route.host).sort()).toEqual([
      '2001:db8::1', 'example.com', 'xn--bcher-kva.test',
    ]);
  });

  it('同域不同子域名和端口共享临时备用，其它域名仍独立决策', async () => {
    const { relay, web, primary, backup } = await setup('deny-all');
    const port = portOf(web);
    expect(await request(relay.port, 'www.example.com', port)).toContain('ok');
    expect(await request(relay.port, 'api.example.com', port)).toContain('ok');
    expect(await request(relay.port, 'www.other.com', port)).toContain('ok');
    expect(primary.targets).toEqual([`www.example.com:${port}`, `www.other.com:${port}`]);
    expect(backup.targets).toEqual([
      `www.example.com:${port}`, `api.example.com:${port}`, `www.other.com:${port}`,
    ]);
    expect(relay.getStatus().routes).toHaveLength(2);
    expect(relay.getStatus().routes.map((route) => route.host).sort()).toEqual(['example.com', 'other.com']);
  });

  it('主备均失败不会直连，建连前只在备用写入一次应用数据', async () => {
    const failed = await setup('deny-all', 'deny-all');
    let directRequests = 0;
    const web = webServer(() => { directRequests += 1; });
    cleanup.push(web);
    await listen(web);
    const response = await request(failed.relay.port, 'seller.test', portOf(web));
    expect(response).toContain('502');
    expect(directRequests).toBe(0);
    expect(failed.relay.getStatus().active).toBe('unavailable');
    failed.relay.reportPrimaryStreamFailure({ host: 'seller.test', port: portOf(web), scheme: 'https' });
    expect(failed.relay.getStatus().active).toBe('unavailable');
    expect(failed.relay.getStatus().routes[0]?.reason).toBe('BACKUP_PROXY_FAILED');

    const beforeWrite = await setup('deny-all');
    expect(await plainHttpRequest(beforeWrite.relay.port, 'seller.test', portOf(beforeWrite.web), 'POST'))
      .toContain('ok');
    expect(beforeWrite.primary.targets).toHaveLength(1);
    expect(beforeWrite.backup.targets).toHaveLength(1);
    expect(beforeWrite.backup.requests.join('').match(/body/g)).toHaveLength(1);
  });

  it('安全预检只重发无正文 OPTIONS，主链路断流后真实请求直接使用备用', async () => {
    const established = await setup('drop-after-connect');
    const port = portOf(established.web);
    await established.relay.preflightTarget(
      { host: 'upload.test', port, scheme: 'http' }, '/ApplyUploadInner',
    );
    expect(established.primary.targets).toEqual([`upload.test:${port}`]);
    expect(established.backup.targets).toEqual([`upload.test:${port}`]);
    expect(established.primary.requests.join('')).toContain('OPTIONS /ApplyUploadInner HTTP/1.1');
    expect(established.backup.requests.join('')).toContain('OPTIONS /ApplyUploadInner HTTP/1.1');
    expect(established.primary.requests.join('')).not.toContain('POST');
    expect(established.backup.requests.join('')).not.toContain('POST');

    expect(await plainHttpRequest(established.relay.port, 'upload.test', port, 'POST')).toContain('ok');
    expect(established.primary.targets).toHaveLength(1);
    expect(established.backup.targets).toHaveLength(2);
    expect(established.relay.getStatus().routes[0]).toMatchObject({
      host: 'upload.test', active: 'backup', reason: 'PRIMARY_TARGET_STREAM_FAILED', pinnedForSession: false, kind: 'temporary-host',
    });
  });

  it('Chromium 确认建连后断流时不重放当前 POST，后续新连接才使用备用', async () => {
    const established = await setup('drop-after-connect');
    const port = portOf(established.web);
    await expect(request(established.relay.port, 'upload.test', port, 'POST'))
      .rejects.toThrow('relay socket closed');
    expect(established.primary.targets).toHaveLength(1);
    expect(established.backup.targets).toHaveLength(0);

    established.relay.reportPrimaryStreamFailure({ host: 'UPLOAD.test.', port, scheme: 'https' });
    established.relay.reportPrimaryStreamFailure({ host: 'upload.test', port, scheme: 'https' });
    expect(await request(established.relay.port, 'upload.test', port, 'POST')).toContain('ok');
    expect(established.primary.targets).toHaveLength(1);
    expect(established.backup.targets).toEqual([`upload.test:${port}`]);
    expect(established.relay.getStatus().routes[0]).toMatchObject({
      host: 'upload.test', active: 'backup', reason: 'PRIMARY_TARGET_STREAM_FAILED', pinnedForSession: false, kind: 'temporary-host',
    });
    expect(established.backup.requests.join('').match(/body/g)).toHaveLength(1);

    const plain = await setup('drop-after-connect');
    await expect(plainHttpRequest(plain.relay.port, 'upload.test', portOf(plain.web), 'POST'))
      .rejects.toThrow('relay socket closed');
    plain.relay.reportPrimaryStreamFailure({ host: 'upload.test', port: portOf(plain.web), scheme: 'http' });
    expect(await plainHttpRequest(plain.relay.port, 'upload.test', portOf(plain.web), 'POST')).toContain('ok');
    expect(plain.primary.targets).toHaveLength(1);
    expect(plain.backup.targets).toHaveLength(1);
    expect(plain.backup.requests.join('').match(/body/g)).toHaveLength(1);
  });

  it('固定资源直接走备用，临时路由恢复和删除规则不会互相污染', async () => {
    const now = new Date().toISOString();
    const { relay, web, primary, backup } = await setup('allow', 'allow');
    const port = portOf(web);
    const fixed: ProxyResourceRoute = {
      profileId: relay.getStatus().profileId, host: 'VIDEO.test.', port, scheme: 'https',
      mode: 'backup-only', source: 'manual', evidenceCount: 0, createdAt: now, updatedAt: now,
    };
    relay.upsertResourceRoute(fixed);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(await request(relay.port, 'seller.test', port)).toContain('ok');
    expect(primary.targets).toEqual([`seller.test:${port}`]);
    expect(backup.targets).toEqual([`video.test:${port}`]);
    expect(relay.getStatus().routes[0]).toMatchObject({ kind: 'fixed-resource', pinnedForSession: true });

    relay.restorePrimary();
    expect(relay.getStatus().routes).toHaveLength(1);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(primary.targets).toEqual([`seller.test:${port}`]);
    relay.removeResourceRoute({ host: 'video.test', port, scheme: 'https' });
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(primary.targets).toEqual([`seller.test:${port}`, `video.test:${port}`]);
  });

  it('固定备用失败不得回退主代理，关闭主备功能时固定规则不生效', async () => {
    const blocked = await setup('allow', 'deny-all');
    const now = new Date().toISOString();
    const route: ProxyResourceRoute = {
      profileId: blocked.relay.getStatus().profileId, host: 'video.test', port: portOf(blocked.web), scheme: 'https',
      mode: 'backup-only', source: 'manual', evidenceCount: 0, createdAt: now, updatedAt: now,
    };
    blocked.relay.upsertResourceRoute(route);
    expect(await request(blocked.relay.port, 'video.test', portOf(blocked.web))).toContain('502');
    expect(blocked.primary.targets).toEqual([]);

    const disabled = await setup('allow', 'allow', { enabled: false });
    disabled.relay.upsertResourceRoute({ ...route, profileId: disabled.relay.getStatus().profileId, port: portOf(disabled.web) });
    expect(await request(disabled.relay.port, 'video.test', portOf(disabled.web))).toContain('ok');
    expect(disabled.primary.targets).toEqual([`video.test:${portOf(disabled.web)}`]);
    expect(disabled.backup.targets).toEqual([]);
  });

  it('临时主机冷却后半开，连续两次主链路成功才清除备用状态', async () => {
    vi.useFakeTimers();
    const { relay, web, primary, backup } = await setup('deny-video', 'allow', {
      timing: { hostCooldownsMs: [1000], recoverySuccessThreshold: 2 },
    });
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    primary.setMode('allow');
    await vi.advanceTimersByTimeAsync(1001);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus().active).toBe('partial-backup');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'primary', routes: [] });
    expect(primary.targets).toHaveLength(3);
    expect(backup.targets).toHaveLength(1);
  });

  it('全局故障合并临时主机记录、冻结学习并保留固定规则，恢复后只清临时状态', async () => {
    vi.useFakeTimers();
    let healthy = false;
    const learned = vi.fn();
    const now = new Date().toISOString();
    const fixed: ProxyResourceRoute = {
      profileId: `profile-${profileSequence + 1}`, host: 'fixed.test', port: 443, scheme: 'https',
      mode: 'backup-only', source: 'manual', evidenceCount: 0, createdAt: now, updatedAt: now,
    };
    const { relay, web } = await setup('deny-all', 'allow', {
      resourceRoutes: [fixed],
      checkPrimary: async () => healthy,
      onResourceRouteLearned: learned,
      globalFailover: true,
      automaticResourceLearning: true,
      timing: {
        globalFailureWindowMs: 10_000, globalFailureHostThreshold: 3,
        hostCooldownsMs: [1000], recoveryDelaysMs: [1000], recoverySuccessThreshold: 2,
      },
    });
    const port = portOf(web);
    // 故障期第一条证据就必须被否决，不能等积累后写成固定规则。
    expect(await request(relay.port, 'one.test', port)).toContain('ok');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(learned).not.toHaveBeenCalled();
    expect(relay.getStatus().routes.some((route) => route.kind === 'temporary-profile')).toBe(true);

    expect(await request(relay.port, 'two.test', port)).toContain('ok');
    expect(await request(relay.port, 'three.test', port)).toContain('ok');
    expect(await request(relay.port, 'fixed.test', port)).toContain('ok');
    expect(relay.getStatus().routes.filter((route) => route.kind === 'temporary-host')).toHaveLength(0);
    expect(relay.getStatus().routes.filter((route) => route.kind === 'fixed-resource')).toHaveLength(1);

    healthy = true;
    await vi.advanceTimersByTimeAsync(1001);
    expect(relay.getStatus().primaryRecovery?.consecutiveSuccesses).toBe(1);
    await vi.advanceTimersByTimeAsync(1001);
    expect(relay.getStatus().routes).toHaveLength(1);
    expect(relay.getStatus().routes[0]).toMatchObject({ kind: 'fixed-resource', host: 'fixed.test' });
    expect(learned).not.toHaveBeenCalled();
  });

  it('多个无关主机同时失败且实时健康检查失败时合并成一条全局临时状态', async () => {
    const { relay, web } = await setup('deny-all', 'allow', {
      checkPrimary: async () => false,
      globalFailover: true,
      timing: { globalFailureWindowMs: 10_000, globalFailureHostThreshold: 3, recoveryDelaysMs: [60_000] },
    });
    const port = portOf(web);
    expect(await request(relay.port, 'one.test', port)).toContain('ok');
    expect(await request(relay.port, 'two.test', port)).toContain('ok');
    expect(relay.getStatus().routes.filter((route) => route.kind === 'temporary-host')).toHaveLength(2);
    expect(await request(relay.port, 'three.test', port)).toContain('ok');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(relay.getStatus().active).toBe('backup');
    expect(relay.getStatus().routes).toHaveLength(1);
    expect(relay.getStatus().routes[0]).toMatchObject({
      scope: 'profile', kind: 'temporary-profile', reason: 'PRIMARY_PROXY_GLOBAL_OUTAGE', pinnedForSession: false,
    });
  });

  it('并发全局故障只共享一次实时健康检查，不形成探测或固定学习风暴', async () => {
    const checkPrimary = vi.fn(async () => {
      await Promise.resolve();
      return false;
    });
    const learned = vi.fn();
    const { relay, web } = await setup('deny-all', 'allow', {
      checkPrimary, onResourceRouteLearned: learned,
      globalFailover: true,
      timing: { globalFailureHostThreshold: 3, recoveryDelaysMs: [60_000] },
    });
    const port = portOf(web);
    const responses = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      request(relay.port, `host-${index}.test`, port)));
    expect(responses.every((response) => response.includes('ok'))).toBe(true);
    for (let flush = 0; flush < 8; flush += 1) await Promise.resolve();
    expect(checkPrimary).toHaveBeenCalledTimes(1);
    expect(learned).not.toHaveBeenCalled();
    expect(relay.getStatus().routes).toHaveLength(1);
    expect(relay.getStatus().routes[0]).toMatchObject({ kind: 'temporary-profile', scope: 'profile' });
  });

  it('主代理整体健康时跨时间窗口积累证据，达到阈值后自动学习固定资源规则', async () => {
    vi.useFakeTimers();
    const learned = vi.fn();
    const { relay, web, primary, backup } = await setup('deny-video', 'allow', {
      checkPrimary: async () => true,
      onResourceRouteLearned: learned,
      automaticResourceLearning: true,
      timing: {
        hostCooldownsMs: [1000], evidenceMinIntervalMs: 1000, evidenceRequired: 2,
        globalFailureHostThreshold: 99,
      },
    });
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(learned).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1001);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(learned).toHaveBeenCalledOnce();
    expect(learned.mock.calls[0]?.[0]).toMatchObject({
      host: 'video.test', port, scheme: 'https', source: 'learned', evidenceCount: 2,
    });
    expect(relay.getStatus().routes[0]).toMatchObject({ kind: 'fixed-resource', resourceRouteSource: 'learned' });
    const primaryCount = primary.targets.length;
    const backupCount = backup.targets.length;
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(primary.targets).toHaveLength(primaryCount);
    expect(backup.targets).toHaveLength(backupCount + 1);
  });
});
