import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProfileProxyStatus } from '@shadowedge/core';
import { startFailoverRelay, type FailoverRelayHandle } from '../src/failover-relay.js';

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
}

type ProxyMode = 'allow' | 'deny-video' | 'deny-all' | 'auth-error' | 'drop-after-connect';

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
  const server = track(createServer((client) => {
    let head = '';
    const onData = (chunk: Buffer): void => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      client.off('data', onData);
      const target = head.split(' ')[1] ?? '';
      targets.push(target);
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
  backupMode: 'allow' | 'deny-all' = 'allow',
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
      onStatus: (status) => events.push(status),
    },
  );
  cleanup.push(relay);
  return { web, primary, backup, relay, events };
}

describe('主备代理自动故障分流', () => {
  it('仅备用失败主机并固定会话决策，其他主机和第二环境不受影响', async () => {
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

  it('主代理 TCP 连接失败时进行环境级备用', async () => {
    const { relay, web, primary } = await setup('allow');
    await new Promise<void>((resolve) => primary.server.close(() => resolve()));
    expect(await request(relay.port, 'seller.test', portOf(web))).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'backup' });
    expect(relay.getStatus().routes[0]).toMatchObject({
      scope: 'profile', reason: 'PRIMARY_PROXY_CONNECT_FAILED',
    });
  });

  it('主代理恢复后当前会话仍固定备用，新主机才继续尝试主代理', async () => {
    const { relay, web, primary, backup } = await setup('deny-video');
    const port = portOf(web);
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    primary.setMode('allow');
    expect(await request(relay.port, 'video.test', port)).toContain('ok');
    expect(await request(relay.port, 'seller.test', port)).toContain('ok');
    expect(primary.targets).toEqual([`video.test:${port}`, `seller.test:${port}`]);
    expect(backup.targets).toEqual([`video.test:${port}`, `video.test:${port}`]);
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

  it('主备失败在本会话保持失败，检查代理后下一会话重新决策并可恢复', async () => {
    const { relay, web, primary, backup } = await setup('deny-all', 'deny-all');
    const port = portOf(web);
    expect(await request(relay.port, 'seller.test', port)).toContain('502');
    expect(relay.getStatus().active).toBe('unavailable');
    backup.setMode('allow');
    expect(await request(relay.port, 'seller.test', port)).toContain('502');
    expect(primary.targets).toHaveLength(1);
    expect(backup.targets).toHaveLength(1);
    expect(relay.getStatus().routes[0]).toMatchObject({ active: 'unavailable', pinnedForSession: true });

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
    expect(nextSession.getStatus().routes[0]).toMatchObject({ active: 'backup', pinnedForSession: true });
  });

  it('代理认证失败才进行环境级备用', async () => {
    const { relay, web } = await setup('auth-error');
    expect(await request(relay.port, 'seller.test', portOf(web))).toContain('ok');
    expect(relay.getStatus()).toMatchObject({ active: 'backup' });
    expect(relay.getStatus().routes[0]).toMatchObject({ scope: 'profile', reason: 'PRIMARY_PROXY_AUTH_FAILED' });
  });

  it('路由键规范化主机并区分 scheme，完整支持带括号的 IPv6 authority', async () => {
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
      `Example.COM.:${port}`, `example.com:${port}`, `xn--bcher-kva.test.:${port}`, `[2001:DB8::1]:${port}`,
    ]);
    expect(backup.targets).toHaveLength(7);
    expect(relay.getStatus().routes.map((route) => route.host).sort()).toEqual([
      '2001:db8::1', 'example.com', 'example.com', 'xn--bcher-kva.test',
    ]);
  });

  it('主备均失败不会直连，已建立隧道后也不会换代理重放', async () => {
    const failed = await setup('deny-all', 'deny-all');
    let directRequests = 0;
    const web = webServer(() => { directRequests += 1; });
    cleanup.push(web);
    await listen(web);
    const response = await request(failed.relay.port, 'seller.test', portOf(web));
    expect(response).toContain('502');
    expect(directRequests).toBe(0);
    expect(failed.relay.getStatus().active).toBe('unavailable');

    const established = await setup('drop-after-connect');
    await expect(request(established.relay.port, 'seller.test', portOf(established.web), 'POST'))
      .rejects.toThrow('relay socket closed');
    expect(established.primary.targets).toHaveLength(1);
    expect(established.backup.targets).toHaveLength(0);

    const plain = await setup('drop-after-connect');
    await expect(plainHttpRequest(plain.relay.port, 'seller.test', portOf(plain.web), 'POST'))
      .rejects.toThrow('relay socket closed');
    expect(plain.primary.targets).toHaveLength(1);
    expect(plain.backup.targets).toHaveLength(0);

    const beforeWrite = await setup('deny-all');
    expect(await plainHttpRequest(beforeWrite.relay.port, 'seller.test', portOf(beforeWrite.web), 'POST'))
      .toContain('ok');
    expect(beforeWrite.primary.targets).toHaveLength(1);
    expect(beforeWrite.backup.targets).toHaveLength(1);
    expect(beforeWrite.backup.requests.join('').match(/body/g)).toHaveLength(1);
  });
});
