import { createHash } from 'node:crypto';
import { describe, expect, it, afterEach } from 'vitest';
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { startRelay, type RelayHandle } from '../src/relay.js';

/** 微型 SOCKS5 服务端：校验认证后直连目标并转发。 */
function fakeSocks5(
  expectAuth: { user: string; pass: string } | null,
  dial: (host: string, port: number) => Socket,
): Server {
  return createServer((socket: Socket) => {
    let stage = 0;
    const onData = (buf: Buffer) => {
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
      } else if (stage >= 1) {
        // 拨号前必须摘掉监听，否则后续管道数据会被当作 SOCKS5 报文解析
        socket.off('data', onData);
        const hostLen = buf[4]!;
        const host = buf.subarray(5, 5 + hostLen).toString();
        const port = buf.readUInt16BE(5 + hostLen);
        const onward = dial(host, port);
        onward.once('connect', () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          socket.pipe(onward).pipe(socket);
        });
        onward.once('error', () => socket.destroy());
        stage = 99;
      }
    };
    socket.on('data', onData);
  });
}

/** 回显一个固定 JSON 的微型 HTTP 服务。 */
function fakeWebServer(body: string): Server {
  return createServer((socket: Socket) => {
    socket.once('data', () => {
      socket.end(
        `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
  });
}

/** 经中继发一次 CONNECT + 原始请求。 */
function relayRequest(relayPort: number, target: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(relayPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let buf = '';
    let tunneled = false;
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (!tunneled && buf.includes('\r\n\r\n')) {
        tunneled = true;
        buf = '';
        socket.write(request);
      } else if (tunneled && buf.includes('\r\n\r\n') && buf.includes('{')) {
        resolve(buf);
        socket.destroy();
      }
    });
    socket.once('error', reject);
    setTimeout(() => reject(new Error('relayRequest 超时')), 8000);
  });
}

let cleanup: Array<Server | RelayHandle> = [];
afterEach(async () => {
  for (const item of cleanup) {
    if ('close' in item && typeof item.close === 'function') await item.close();
  }
  cleanup = [];
});

const listen = (server: Server) =>
  new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const portOf = (server: Server) => (server.address() as { port: number }).port;

describe('本地代理中继网关', () => {
  it('CONNECT 经带认证的 SOCKS5 第二跳转发，浏览器侧零配置', async () => {
    const web = fakeWebServer('{"ip":"9.9.9.9"}');
    const socks = fakeSocks5({ user: 'u', pass: 'p' }, () => netConnect(portOf(web), '127.0.0.1'));
    cleanup.push(web, socks);
    await Promise.all([listen(web), listen(socks)]);

    const relay = await startRelay({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: portOf(socks),
      username: 'u',
      password: 'p',
    });
    cleanup.push(relay);

    const resp = await relayRequest(
      relay.port,
      'example.com:80',
      'GET /ip HTTP/1.1\r\nHost: example.com\r\n\r\n',
    );
    expect(resp).toContain('9.9.9.9');
  });

  it('上游建连延迟时不丢失请求头之后到达的大正文', async () => {
    const expected = Buffer.alloc(256 * 1024);
    for (let index = 0; index < expected.length; index += 1) expected[index] = index % 251;
    const expectedHash = createHash('sha256').update(expected).digest('hex');
    const origin = createServer((socket) => {
      const chunks: Buffer[] = [];
      let responded = false;
      const respond = (status: string, body: string) => {
        if (responded) return;
        responded = true;
        socket.end(
          `HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      };
      const fallback = setTimeout(() => {
        const size = Buffer.concat(chunks).length;
        respond('400 Bad Request', `incomplete:${size}`);
      }, 500);
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        const input = Buffer.concat(chunks);
        const headerEnd = input.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const contentLength = Number(
          input
            .subarray(0, headerEnd)
            .toString('latin1')
            .match(/Content-Length: (\d+)/i)?.[1],
        );
        const body = input.subarray(headerEnd + 4);
        if (body.length < contentLength) return;
        clearTimeout(fallback);
        respond(
          '200 OK',
          createHash('sha256').update(body.subarray(0, contentLength)).digest('hex'),
        );
      });
    });
    cleanup.push(origin);
    await listen(origin);
    const relay = await startRelay(
      { protocol: 'http', host: '127.0.0.1', port: 1 },
      {
        tunnel: async () => {
          await new Promise((resolve) => setTimeout(resolve, 75));
          return new Promise<Socket>((resolve, reject) => {
            const socket = netConnect(portOf(origin), '127.0.0.1', () => resolve(socket));
            socket.once('error', reject);
          });
        },
      },
    );
    cleanup.push(relay);

    const response = await new Promise<string>((resolve, reject) => {
      const client = netConnect(relay.port, '127.0.0.1', () => {
        client.write(
          `POST http://upload.example/ HTTP/1.1\r\nHost: upload.example\r\nContent-Length: ${expected.length}\r\nConnection: close\r\n\r\n`,
        );
        setTimeout(() => {
          for (let offset = 0; offset < expected.length; offset += 4096) {
            client.write(expected.subarray(offset, offset + 4096));
          }
        }, 10);
      });
      const chunks: Buffer[] = [];
      client.on('data', (chunk: Buffer) => chunks.push(chunk));
      client.once('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
      client.once('error', reject);
      setTimeout(() => {
        client.destroy();
        reject(new Error('大正文转发超时'));
      }, 2000).unref();
    });
    expect(response).toContain('HTTP/1.1 200 OK');
    expect(response.endsWith(expectedHash)).toBe(true);
  });

  it('普通 HTTP 去掉代理专用请求头并改写为 origin-form', async () => {
    let received = '';
    const origin = createServer((socket) => {
      socket.once('data', (chunk: Buffer) => {
        received = chunk.toString('latin1');
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      });
    });
    cleanup.push(origin);
    await listen(origin);
    const relay = await startRelay(
      { protocol: 'http', host: '127.0.0.1', port: 1 },
      {
        tunnel: () =>
          new Promise<Socket>((resolve, reject) => {
            const socket = netConnect(portOf(origin), '127.0.0.1', () => resolve(socket));
            socket.once('error', reject);
          }),
      },
    );
    cleanup.push(relay);
    const response = await new Promise<string>((resolve, reject) => {
      const socket = netConnect(relay.port, '127.0.0.1', () => {
        socket.write(
          'GET http://example.com/ip?format=json HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic secret\r\nProxy-Connection: keep-alive\r\n\r\n',
        );
      });
      let data = '';
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString('latin1');
      });
      socket.once('end', () => resolve(data));
      socket.once('error', reject);
    });
    expect(response).toContain('200 OK');
    expect(received).toMatch(/^GET \/ip\?format=json HTTP\/1\.1\r\n/);
    expect(received).toContain('Host: example.com');
    expect(received).not.toMatch(/proxy-(?:authorization|connection):/i);
  });

  it('环回地址直连，不触碰隧道', async () => {
    const web = fakeWebServer('{"direct":true}');
    cleanup.push(web);
    await listen(web);
    // 代理凭据故意给一个不存在的服务：若走了隧道必然失败
    const relay = await startRelay({ protocol: 'socks5', host: '127.0.0.1', port: 1 });
    cleanup.push(relay);

    const resp = await relayRequest(
      relay.port,
      `127.0.0.1:${portOf(web)}`,
      'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n',
    );
    expect(resp).toContain('"direct":true');
  });

  it('第二跳不可达时返回 502 而不是挂起', async () => {
    const relay = await startRelay(
      { protocol: 'socks5', host: '127.0.0.1', port: 1 },
      { timeoutMs: 500 },
    );
    cleanup.push(relay);
    const resp = await new Promise<string>((resolve) => {
      const socket = netConnect(relay.port, '127.0.0.1', () => {
        socket.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
      });
      let buf = '';
      socket.on('data', (c: Buffer) => {
        buf += c.toString();
        if (buf.includes('\r\n\r\n')) {
          resolve(buf);
          socket.destroy();
        }
      });
    });
    expect(resp).toContain('502');
  });

  it('关闭中继会同时回收浏览器连接和仍在传输的上游隧道', async () => {
    let upstream: Socket | undefined;
    const tunnel = createServer((socket) => {
      upstream = socket;
    });
    cleanup.push(tunnel);
    await listen(tunnel);
    const relay = await startRelay(
      { protocol: 'http', host: '127.0.0.1', port: 1 },
      {
        tunnel: () =>
          new Promise<Socket>((resolve, reject) => {
            const socket = netConnect(portOf(tunnel), '127.0.0.1', () => resolve(socket));
            socket.once('error', reject);
          }),
      },
    );
    cleanup.push(relay);
    const client = netConnect(relay.port, '127.0.0.1', () => {
      client.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n');
    });
    await new Promise<void>((resolve, reject) => {
      client.once('data', () => resolve());
      client.once('error', reject);
    });
    expect(upstream).toBeDefined();
    await relay.close();
    await expect.poll(() => upstream?.destroyed, { timeout: 1000 }).toBe(true);
    client.destroy();
  });
});
