import { describe, expect, it, afterEach } from 'vitest';
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { connectViaHttp, connectViaSocks5, createTunnelConnector, httpGetOverSocket, openTunnel } from '../src/tunnel.js';

/** 微型 HTTP CONNECT 上游：真实拨号到 CONNECT 目标并双向转发。 */
function fakeHttpUpstream(
  dial: (host: string, port: number) => Socket = (host, port) => netConnect(port, host),
): { server: Server; port: () => number; targets: string[] } {
  const targets: string[] = [];
  const server = createServer((socket: Socket) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        socket.off('data', onData);
        const targetLine = buf.split('\r\n')[0] ?? '';
        targets.push(targetLine);
        const authority = new URL(`http://${targetLine.split(' ')[1] ?? ''}`);
        const host = authority.hostname.replace(/^\[|\]$/g, '');
        const onward = dial(host, Number(authority.port));
        onward.once('connect', () => {
          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
          socket.pipe(onward).pipe(socket);
        });
        onward.once('error', () => socket.destroy());
      }
    };
    socket.on('data', onData);
  });
  server.listen(0, '127.0.0.1');
  return { server, port: () => (server.address() as { port: number }).port, targets };
}

/** 微型 SOCKS5 服务端：校验握手与认证，然后把请求原样回显。 */
function fakeSocks5(expectAuth: { user: string; pass: string } | null): {
  server: Server;
  port: () => number;
} {
  const server = createServer((socket: Socket) => {
    let stage = 0;
    socket.on('data', (buf: Buffer) => {
      if (stage === 0) {
        stage = 1;
        socket.write(Buffer.from([0x05, expectAuth ? 0x02 : 0x00]));
      } else if (stage === 1 && expectAuth) {
        stage = 2;
        const userLen = buf[1]!;
        const user = buf.subarray(2, 2 + userLen).toString();
        const passLen = buf[2 + userLen]!;
        const pass = buf.subarray(3 + userLen, 3 + userLen + passLen).toString();
        socket.write(
          Buffer.from([0x01, user === expectAuth.user && pass === expectAuth.pass ? 0x00 : 0x01]),
        );
      } else {
        const atyp = buf[3]!;
        const hostLen = atyp === 0x03 ? buf[4]! : atyp === 0x01 ? 4 : 16;
        const addressOffset = atyp === 0x03 ? 5 : 4;
        const host = atyp === 0x04
          ? buf.subarray(addressOffset, addressOffset + hostLen).toString('hex')
          : atyp === 0x01
            ? [...buf.subarray(addressOffset, addressOffset + hostLen)].join('.')
            : buf.subarray(addressOffset, addressOffset + hostLen).toString();
        const port = buf.readUInt16BE(addressOffset + hostLen);
        const response = Buffer.concat([
          Buffer.from([0x05, 0x00, 0x00, atyp === 0x04 ? 0x04 : 0x01]),
          Buffer.alloc(atyp === 0x04 ? 16 : 4),
          Buffer.from([port >> 8, port & 0xff]),
        ]);
        socket.write(response);
        socket.on('data', (req: Buffer) => {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n' +
              JSON.stringify({ host, received: req.toString().slice(0, 20) }),
          );
          socket.end();
        });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  return { server, port: () => (server.address() as { port: number }).port };
}

let servers: Server[] = [];
const openSockets = new Set<Socket>();
afterEach(() => {
  for (const socket of openSockets) socket.destroy();
  openSockets.clear();
  servers.forEach((s) => s.close());
  servers = [];
});

describe('隧道超时资源回收', () => {
  it.each(['http', 'socks5'] as const)('%s 握手超时必须关闭已建立的代理 socket', async (protocol) => {
    const server = createServer((socket) => {
      openSockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => openSockets.delete(socket));
      socket.on('data', () => undefined);
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const proxy = { host: '127.0.0.1', port: (server.address() as { port: number }).port };
    const pending = protocol === 'http'
      ? connectViaHttp(proxy, { host: 'example.com', port: 443 }, { timeoutMs: 30 })
      : connectViaSocks5(proxy, { host: 'example.com', port: 443 }, { timeoutMs: 30 });
    await expect(pending).rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE', retryable: true });
    await expect.poll(() => openSockets.size, { timeout: 1000 }).toBe(0);
  });
});

describe('SOCKS5 隧道', () => {
  it('无认证握手并传输数据', async () => {
    const fake = fakeSocks5(null);
    servers.push(fake.server);
    await new Promise((r) => fake.server.once('listening', r));
    const socket = await connectViaSocks5(
      { host: '127.0.0.1', port: fake.port() },
      { host: 'example.com', port: 80 },
    );
    const resp = await httpGetOverSocket(
      socket,
      { host: 'example.com', port: 80, tls: false },
      '/ip',
    );
    expect(resp.status).toBe(200);
    expect(resp.body).toContain('example.com');
  });

  it('用户名密码认证成功', async () => {
    const fake = fakeSocks5({ user: 'test-user', pass: 'test-pass' });
    servers.push(fake.server);
    await new Promise((r) => fake.server.once('listening', r));
    const socket = await connectViaSocks5(
      { host: '127.0.0.1', port: fake.port(), username: 'test-user', password: 'test-pass' },
      { host: 'example.com', port: 80 },
    );
    socket.destroy();
  });

  it('密码错误时抛出可重试错误', async () => {
    const fake = fakeSocks5({ user: 'u', pass: 'right' });
    servers.push(fake.server);
    await new Promise((r) => fake.server.once('listening', r));
    await expect(
      connectViaSocks5(
        { host: '127.0.0.1', port: fake.port(), username: 'u', password: 'wrong' },
        { host: 'x', port: 80 },
      ),
    ).rejects.toThrowError(/认证失败/);
  });
});

describe('HTTP CONNECT 隧道', () => {
  it('保留与 CONNECT 响应同批到达的 WebSocket 握手和二进制帧', async () => {
    const earlyPayload = Buffer.from([
      ...Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n', 'latin1'),
      0x81, 0x02, 0x6f, 0x6b, 0x00, 0xff,
    ]);
    const server = createServer((upstream) => {
      openSockets.add(upstream);
      upstream.once('close', () => openSockets.delete(upstream));
      upstream.once('data', () => {
        upstream.write(Buffer.concat([
          Buffer.from('HTTP/1.1 200 Connection established\r\n\r\n', 'latin1'),
          earlyPayload,
        ]));
      });
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试代理未监听');

    const socket = await connectViaHttp(
      { host: '127.0.0.1', port: address.port },
      { host: 'socket.example', port: 80 },
    );
    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        const combined = Buffer.concat(chunks);
        if (combined.length >= earlyPayload.length) {
          socket.pause();
          resolve(combined.subarray(0, earlyPayload.length));
        }
      });
      socket.once('error', reject);
      socket.resume();
    });

    expect(received.equals(earlyPayload)).toBe(true);
    socket.destroy();
  });
});

describe('多跳链路（入口 → 中间节点 → 出口）', () => {
  it('HTTP CONNECT 上游 → HTTP 第二跳：恢复第一层暂停的 socket 并传输应用数据', async () => {
    const upstream = fakeHttpUpstream();
    const web = createServer((socket) => {
      socket.once('data', () => socket.end(
        'HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\napi.ip.sb',
      ));
    });
    const secondHop = fakeHttpUpstream(() => netConnect(
      (web.address() as { port: number }).port,
      '127.0.0.1',
    ));
    servers.push(upstream.server, secondHop.server, web);
    upstream.server.listen(0, '127.0.0.1');
    secondHop.server.listen(0, '127.0.0.1');
    web.listen(0, '127.0.0.1');
    await Promise.all([
      new Promise((resolve) => upstream.server.once('listening', resolve)),
      new Promise((resolve) => secondHop.server.once('listening', resolve)),
      new Promise((resolve) => web.once('listening', resolve)),
    ]);

    const socket = await openTunnel(
      { protocol: 'http', host: '127.0.0.1', port: secondHop.port() },
      { host: 'api.ip.sb', port: 80 },
      { upstream: { protocol: 'http', host: '127.0.0.1', port: upstream.port() } },
    );
    const response = await httpGetOverSocket(socket, { host: 'api.ip.sb', port: 80, tls: false }, '/ip');
    expect(response.status).toBe(200);
    expect(response.body).toBe('api.ip.sb');
    expect(upstream.targets[0]).toBe(`CONNECT 127.0.0.1:${secondHop.port()} HTTP/1.1`);
    expect(secondHop.targets[0]).toBe('CONNECT api.ip.sb:80 HTTP/1.1');
  });

  it('两个前置按顺序拨号，并在出口完成最后一次代理握手', async () => {
    const entry = fakeHttpUpstream();
    const middle = fakeHttpUpstream();
    const exit = fakeSocks5(null);
    servers.push(entry.server, middle.server, exit.server);
    entry.server.listen(0, '127.0.0.1');
    middle.server.listen(0, '127.0.0.1');
    exit.server.listen(0, '127.0.0.1');
    await Promise.all([
      new Promise((resolve) => entry.server.once('listening', resolve)),
      new Promise((resolve) => middle.server.once('listening', resolve)),
      new Promise((resolve) => exit.server.once('listening', resolve)),
    ]);

    const socket = await openTunnel(
      { protocol: 'socks5', host: '127.0.0.1', port: exit.port() },
      { host: 'multi-hop.example', port: 80 },
      {
        upstreams: [
          { protocol: 'http', host: '127.0.0.1', port: entry.port() },
          { protocol: 'http', host: '127.0.0.1', port: middle.port() },
        ],
      },
    );
    const response = await httpGetOverSocket(
      socket,
      { host: 'multi-hop.example', port: 80, tls: false },
      '/ip',
    );

    expect(response.status).toBe(200);
    expect(response.body).toContain('multi-hop.example');
    expect(entry.targets).toEqual([
      `CONNECT 127.0.0.1:${middle.port()} HTTP/1.1`,
    ]);
    expect(middle.targets).toEqual([
      `CONNECT 127.0.0.1:${exit.port()} HTTP/1.1`,
    ]);
  });

  it('HTTP CONNECT 上游 → SOCKS5 第二跳：先 CONNECT 到第二跳端口，再完成 SOCKS5 握手', async () => {
    const upstream = fakeHttpUpstream();
    const secondHop = fakeSocks5({ user: 'hop-user', pass: 'hop-pass' });
    servers.push(upstream.server, secondHop.server);
    await Promise.all([
      new Promise((r) => upstream.server.once('listening', r)),
      new Promise((r) => secondHop.server.once('listening', r)),
    ]);

    const socket = await openTunnel(
      {
        host: '127.0.0.1',
        port: secondHop.port(),
        protocol: 'socks5',
        username: 'hop-user',
        password: 'hop-pass',
      },
      { host: 'api.ip.sb', port: 443 },
      { upstream: { protocol: 'http', host: '127.0.0.1', port: upstream.port() } },
    );
    const resp = await httpGetOverSocket(
      socket,
      { host: 'api.ip.sb', port: 443, tls: false },
      '/ip',
    );
    expect(resp.status).toBe(200);
    expect(resp.body).toContain('api.ip.sb');
    expect(upstream.targets[0]).toBe(`CONNECT 127.0.0.1:${secondHop.port()} HTTP/1.1`);
  });

  it('第二跳认证失败时链路整体失败', async () => {
    const upstream = fakeHttpUpstream();
    const secondHop = fakeSocks5({ user: 'right', pass: 'pass' });
    servers.push(upstream.server, secondHop.server);
    await Promise.all([
      new Promise((r) => upstream.server.once('listening', r)),
      new Promise((r) => secondHop.server.once('listening', r)),
    ]);

    await expect(
      openTunnel(
        {
          host: '127.0.0.1',
          port: secondHop.port(),
          protocol: 'socks5',
          username: 'wrong',
          password: 'pass',
        },
        { host: 'api.ip.sb', port: 443 },
        { upstream: { protocol: 'http', host: '127.0.0.1', port: upstream.port() } },
      ),
    ).rejects.toThrow('SOCKS5 认证失败');
  });
});

describe('自动本地链路', () => {
  it('代理可直连时不触碰本地代理，后续连接保持直连', async () => {
    const secondHop = fakeSocks5(null);
    const local = fakeHttpUpstream();
    servers.push(secondHop.server, local.server);
    await Promise.all([
      new Promise((r) => secondHop.server.once('listening', r)),
      new Promise((r) => local.server.once('listening', r)),
    ]);
    const connect = createTunnelConnector(
      { protocol: 'socks5', host: '127.0.0.1', port: secondHop.port() },
      { fallbackUpstream: { protocol: 'http', host: '127.0.0.1', port: local.port() } },
    );

    for (const host of ['first.example', 'second.example']) {
      const socket = await connect({ host, port: 80 });
      const response = await httpGetOverSocket(socket, { host, port: 80, tls: false }, '/ip');
      expect(response.status).toBe(200);
      expect(response.body).toContain(host);
    }
    expect(local.targets).toEqual([]);
  });

  it('只有直连代理 TCP 失败才使用本地链路，并在会话内保持该选择', async () => {
    const secondHop = fakeSocks5(null);
    const local = fakeHttpUpstream(() => netConnect(secondHop.port(), '127.0.0.1'));
    servers.push(secondHop.server, local.server);
    await Promise.all([
      new Promise((r) => secondHop.server.once('listening', r)),
      new Promise((r) => local.server.once('listening', r)),
    ]);
    const connect = createTunnelConnector(
      { protocol: 'socks5', host: '127.0.0.1', port: 1 },
      { fallbackUpstream: { protocol: 'http', host: '127.0.0.1', port: local.port() } },
    );

    for (const host of ['first.example', 'second.example']) {
      const socket = await connect({ host, port: 80 });
      const response = await httpGetOverSocket(socket, { host, port: 80, tls: false }, '/ip');
      expect(response.status).toBe(200);
    }
    expect(local.targets).toEqual([
      'CONNECT 127.0.0.1:1 HTTP/1.1',
      'CONNECT 127.0.0.1:1 HTTP/1.1',
    ]);
  });

  it('代理已连接但认证失败时不换路、不重放', async () => {
    const secondHop = fakeSocks5({ user: 'right', pass: 'pass' });
    const local = fakeHttpUpstream();
    servers.push(secondHop.server, local.server);
    await Promise.all([
      new Promise((r) => secondHop.server.once('listening', r)),
      new Promise((r) => local.server.once('listening', r)),
    ]);
    const connect = createTunnelConnector(
      { protocol: 'socks5', host: '127.0.0.1', port: secondHop.port(), username: 'wrong', password: 'pass' },
      { fallbackUpstream: { protocol: 'http', host: '127.0.0.1', port: local.port() } },
    );

    await expect(connect({ host: 'example.com', port: 80 })).rejects.toThrow('SOCKS5 认证失败');
    expect(local.targets).toEqual([]);
  });
});

describe('IPv6 隧道地址', () => {
  it('HTTP CONNECT 使用带括号的 authority', async () => {
    const upstream = fakeHttpUpstream();
    const web = createServer((socket) => socket.end());
    servers.push(upstream.server, web);
    web.listen(0, '::1');
    await Promise.all([
      new Promise((r) => upstream.server.once('listening', r)),
      new Promise((r) => web.once('listening', r)),
    ]);
    const port = (web.address() as { port: number }).port;
    const socket = await openTunnel(
      { protocol: 'http', host: '127.0.0.1', port: upstream.port() },
      { host: '::1', port },
    );
    socket.destroy();
    expect(upstream.targets[0]).toBe(`CONNECT [::1]:${port} HTTP/1.1`);
  });

  it('SOCKS5 使用 ATYP=IPv6 和 16 字节地址', async () => {
    const fake = fakeSocks5(null);
    servers.push(fake.server);
    await new Promise((r) => fake.server.once('listening', r));
    const socket = await connectViaSocks5(
      { host: '127.0.0.1', port: fake.port() },
      { host: '2001:db8::1', port: 443 },
    );
    const resp = await httpGetOverSocket(
      socket,
      { host: '2001:db8::1', port: 443, tls: false },
      '/',
    );
    expect(resp.body).toContain('20010db8000000000000000000000001');
  });
});
