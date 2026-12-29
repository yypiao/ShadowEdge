import { connect as netConnect, isIPv4, isIPv6, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { ShadowEdgeError } from '@shadowedge/core';
import type { ProxyTunnelTarget } from '@shadowedge/core';

/**
 * 最小隧道客户端：SOCKS5（RFC 1928 用户名密码认证）与 HTTP CONNECT。
 * 不引第三方依赖——健康检查与未来 Xray 网关拨测都建立在这 100 行上。
 */

export type TunnelTarget = ProxyTunnelTarget;

export interface TunnelOptions {
  timeoutMs?: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(
      new ShadowEdgeError('E_PROXY_UNREACHABLE', `${label} 超时（${ms}ms）`, { retryable: true }),
    ), ms);
    void promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); },
    );
  });
}

async function connectTcp(target: TunnelTarget, timeoutMs: number, label: string): Promise<Socket> {
  let socket: Socket | undefined;
  const pending = new Promise<Socket>((resolve, reject) => {
    const created = netConnect(target.port, target.host);
    socket = created;
    created.once('connect', () => resolve(created));
    created.once('error', reject);
  });
  try {
    return await withTimeout(pending, timeoutMs, label);
  } catch (error) {
    socket?.destroy();
    throw error;
  }
}

/** 直连目标 TCP；用于把“不使用代理”的主线路纳入统一的主备中继。 */
export function connectDirect(target: TunnelTarget, options: TunnelOptions = {}): Promise<Socket> {
  return connectTcp(target, options.timeoutMs ?? 10000, '直连目标');
}

/** 在已建立的 socket 上完成 SOCKS5 握手 → 认证 → CONNECT。 */
async function socks5HandshakeOver(
  socket: Socket,
  auth: { username?: string; password?: string },
  target: TunnelTarget,
  timeoutMs: number,
): Promise<Socket> {
  const exchange = (payload: Buffer, expect: number, label: string): Promise<Buffer> =>
    withTimeout(
      new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const onData = (chunk: Buffer) => {
          chunks.push(chunk);
          const buf = Buffer.concat(chunks);
          if (buf.length >= expect) {
            socket.off('data', onData);
            socket.off('error', onErr);
            resolve(buf);
          }
        };
        const onErr = (e: Error) => {
          socket.off('data', onData);
          reject(e);
        };
        socket.on('data', onData);
        socket.once('error', onErr);
        socket.write(payload);
        socket.resume();
      }),
      timeoutMs,
      label,
    );

  const fail = (msg: string): never => {
    socket.destroy();
    throw new ShadowEdgeError('E_PROXY_UNREACHABLE', msg, { retryable: true });
  };

  // greeting：支持无认证与用户名密码两种方式
  socket.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
  await new Promise<void>((r) => setImmediate(r));
  const hello = await exchange(Buffer.alloc(0), 2, 'SOCKS5 握手');
  if (hello[0] !== 0x05) fail('SOCKS5 握手失败：协议版本不符');
  if (hello[1] === 0x02) {
    const username = auth.username;
    if (!username) return fail('代理要求用户名密码认证，但未提供凭据');
    const user = Buffer.from(username, 'utf-8');
    const pass = Buffer.from(auth.password ?? '', 'utf-8');
    const authPayload = Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]);
    const authResp = await exchange(authPayload, 2, 'SOCKS5 认证');
    if (authResp[1] !== 0x00) fail('SOCKS5 认证失败：用户名或密码错误');
  } else if (hello[1] !== 0x00) {
    fail(`SOCKS5 无可用认证方式（server=0x${hello[1]?.toString(16)}）`);
  }

  const address = socksAddress(target.host);
  const req = Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00]),
    address,
    Buffer.from([target.port >> 8, target.port & 0xff]),
  ]);
  const resp = await exchange(req, 10, 'SOCKS5 连接目标');
  if (resp[1] !== 0x00) fail(`SOCKS5 连接目标失败（code=0x${resp[1]?.toString(16)}）`);
  return socket;
}

function socksAddress(host: string): Buffer {
  if (isIPv4(host)) {
    return Buffer.from([0x01, ...host.split('.').map(Number)]);
  }
  if (isIPv6(host)) {
    return Buffer.concat([Buffer.from([0x04]), ipv6Bytes(host)]);
  }
  const encoded = Buffer.from(host, 'utf-8');
  if (encoded.length > 255) throw new ShadowEdgeError('E_PROXY_UNREACHABLE', 'SOCKS5 目标主机名过长');
  return Buffer.concat([Buffer.from([0x03, encoded.length]), encoded]);
}

function ipv6Bytes(host: string): Buffer {
  const lastPart = host.split(':').at(-1) ?? '';
  let expanded = host;
  if (lastPart.includes('.')) {
    const octets = lastPart.split('.').map(Number);
    const high = (octets[0]! << 8) | octets[1]!;
    const low = (octets[2]! << 8) | octets[3]!;
    expanded = `${host.slice(0, -lastPart.length)}${high.toString(16)}:${low.toString(16)}`;
  }
  const [head = '', tail = ''] = expanded.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right];
  return Buffer.concat(groups.map((group) => {
    const value = Number.parseInt(group || '0', 16);
    return Buffer.from([value >> 8, value & 0xff]);
  }));
}

/** SOCKS5 CONNECT：握手 → 用户名密码认证 → 连接目标。 */
export async function connectViaSocks5(
  proxy: TunnelTarget & { username?: string; password?: string },
  target: TunnelTarget,
  options: TunnelOptions = {},
): Promise<Socket> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const socket = await connectTcp(proxy, timeoutMs, 'SOCKS5 代理连接');
  try {
    return await socks5HandshakeOver(socket, proxy, target, timeoutMs);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** 在已建立的 socket 上发出 HTTP CONNECT 并校验 2xx。 */
async function httpConnectOver(
  socket: Socket,
  auth: { username?: string; password?: string },
  target: TunnelTarget,
  timeoutMs: number,
): Promise<Socket> {
  const authHeader = auth.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${auth.username}:${auth.password ?? ''}`).toString('base64')}\r\n`
    : '';
  const authority = `${isIPv6(target.host) ? `[${target.host}]` : target.host}:${target.port}`;
  const request = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authHeader}\r\n`;

  const response = await withTimeout(
    new Promise<string>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        socket.off('data', onData);
        socket.pause();
        // WebSocket 等服务可在 CONNECT 响应后立即发送握手或二进制帧。
        // 保留同批及随后到达的字节，交给隧道调用方，而不是在代理解析阶段丢弃。
        const remainder = buf.subarray(end + 4);
        if (remainder.length > 0) socket.unshift(remainder);
        resolve(buf.subarray(0, end + 4).toString('latin1'));
      };
      socket.on('data', onData);
      socket.once('error', reject);
      socket.write(request);
      // 双跳时上一层 CONNECT 为保留应用字节暂停了 socket；恢复后第二层才能消费响应。
      socket.resume();
    }),
    timeoutMs,
    'HTTP CONNECT',
  );

  const statusLine = response.split('\r\n')[0] ?? '';
  if (!/ 2\d\d /.test(statusLine)) {
    socket.destroy();
    throw new ShadowEdgeError('E_PROXY_UNREACHABLE', `HTTP CONNECT 被拒绝: ${statusLine}`, { retryable: true });
  }
  return socket;
}

/** HTTP CONNECT：建立到目标的 TCP 隧道。 */
export async function connectViaHttp(
  proxy: TunnelTarget & { username?: string; password?: string },
  target: TunnelTarget,
  options: TunnelOptions = {},
): Promise<Socket> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const socket = await connectTcp(proxy, timeoutMs, 'HTTP 代理连接');
  try {
    return await httpConnectOver(socket, proxy, target, timeoutMs);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** 上游代理描述：用于「本地代理 → 海外静态」这类双跳链路的第一跳。 */
export interface UpstreamHop {
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

type ProxyEndpoint = TunnelTarget & {
  protocol: 'http' | 'socks5';
  username?: string;
  password?: string;
};

async function proxyHandshakeOver(
  socket: Socket,
  proxy: ProxyEndpoint,
  target: TunnelTarget,
  timeoutMs: number,
): Promise<Socket> {
  return proxy.protocol === 'socks5'
    ? socks5HandshakeOver(socket, proxy, target, timeoutMs)
    : httpConnectOver(socket, proxy, target, timeoutMs);
}

function selectedUpstreams(options: {
  upstream?: UpstreamHop;
  upstreams?: UpstreamHop[];
}): UpstreamHop[] {
  return options.upstreams ?? (options.upstream ? [options.upstream] : []);
}

/**
 * 经上游代理把 TCP 隧道打到第二跳代理的端口上。
 * 返回的 socket 已对准第二跳，调用方在其上继续跑第二跳自己的协议握手。
 */
export async function connectViaUpstream(
  upstream: UpstreamHop,
  nextHop: TunnelTarget,
  options: TunnelOptions = {},
): Promise<Socket> {
  return upstream.protocol === 'socks5'
    ? connectViaSocks5(upstream, nextHop, options)
    : connectViaHttp(upstream, nextHop, options);
}

/**
 * 统一隧道入口：upstreams 按入口 → 靠近出口的前一跳排序，最后与出口代理握手。
 * 每一跳只连接下一跳的代理端口，目标网站请求始终由最终出口发出。
 */
export async function openTunnel(
  proxy: ProxyEndpoint,
  target: TunnelTarget,
  options: TunnelOptions & { upstream?: UpstreamHop; upstreams?: UpstreamHop[] } = {},
): Promise<Socket> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const upstreams = selectedUpstreams(options);
  if (upstreams.length === 0) {
    return proxy.protocol === 'socks5'
      ? connectViaSocks5(proxy, target, { timeoutMs })
      : connectViaHttp(proxy, target, { timeoutMs });
  }
  let socket = await connectTcp(upstreams[0]!, timeoutMs, '前置代理连接');
  try {
    for (const [index, upstream] of upstreams.entries()) {
      const next = upstreams[index + 1] ?? proxy;
      socket = await proxyHandshakeOver(socket, upstream, next, timeoutMs);
    }
    return await proxyHandshakeOver(socket, proxy, target, timeoutMs);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/**
 * 为一个中继会话选择固定出口拓扑。自动本地链路只在直连代理的 TCP 建连失败时启用；
 * 已连上代理后的认证、目标握手或应用错误绝不换路重放。
 */
export function createTunnelConnector(
  proxy: ProxyEndpoint,
  options: TunnelOptions & {
    upstream?: UpstreamHop;
    upstreams?: UpstreamHop[];
    fallbackUpstream?: UpstreamHop;
  } = {},
): (target: TunnelTarget) => Promise<Socket> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const explicitUpstreams = selectedUpstreams(options);
  let fallbackRequired = false;
  let pendingDecision: Promise<void> | undefined;
  const openSelected = (target: TunnelTarget): Promise<Socket> => {
    const upstreams = explicitUpstreams.length > 0
      ? explicitUpstreams
      : fallbackRequired && options.fallbackUpstream ? [options.fallbackUpstream] : [];
    return openTunnel(proxy, target, { timeoutMs, upstreams });
  };

  return async (target) => {
    if (explicitUpstreams.length > 0 || !options.fallbackUpstream || fallbackRequired) {
      return openSelected(target);
    }
    if (pendingDecision) {
      await pendingDecision;
      return openSelected(target);
    }

    const attempt = (async (): Promise<Socket> => {
      let socket: Socket;
      try {
        socket = await connectTcp(proxy, timeoutMs, '代理连接');
      } catch {
        fallbackRequired = true;
        return openSelected(target);
      }
      try {
        return proxy.protocol === 'socks5'
          ? await socks5HandshakeOver(socket, proxy, target, timeoutMs)
          : await httpConnectOver(socket, proxy, target, timeoutMs);
      } catch (error) {
        socket.destroy();
        throw error;
      }
    })();
    const decision = attempt.then(() => undefined, () => undefined);
    pendingDecision = decision;
    try {
      return await attempt;
    } finally {
      if (pendingDecision === decision) pendingDecision = undefined;
    }
  };
}

/** 在隧道上发起一次 HTTP(S) GET，返回状态码与 body（Connection: close，支持 chunked）。 */
export async function httpGetOverSocket(
  socket: Socket,
  target: TunnelTarget & { tls: boolean },
  path: string,
  headers: Record<string, string> = {},
  timeoutMs = 12000,
  signal?: AbortSignal,
): Promise<{ status: number; body: string }> {
  let stream: Socket | TLSSocket = socket;
  const onAbort = () => {
    stream.destroy(new Error('探测已取消'));
  };
  if (signal?.aborted) {
    socket.destroy();
    throw new Error('探测已取消');
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (target.tls) {
      stream = await withTimeout(
        new Promise<TLSSocket>((resolve, reject) => {
          const t = tlsConnect({ socket, servername: target.host }, () => resolve(t));
          t.once('error', reject);
        }),
        timeoutMs,
        'TLS 握手',
      );
    }

    const headerLines = Object.entries({ Host: target.host, 'User-Agent': 'shadowedge-health/0.1', Connection: 'close', ...headers })
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    stream.write(`GET ${path} HTTP/1.1\r\n${headerLines}\r\n`);

    const raw = await withTimeout(
      new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.once('end', () => resolve(Buffer.concat(chunks)));
        stream.once('close', () => resolve(Buffer.concat(chunks)));
        stream.once('error', reject);
        stream.resume();
      }),
      timeoutMs,
      'HTTP 响应',
    );

    const text = raw.toString('latin1');
    const sep = text.indexOf('\r\n\r\n');
    if (sep === -1) throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '代理隧道响应格式异常', { retryable: true });
    const head = text.slice(0, sep);
    let body = text.slice(sep + 4);
    const status = Number(head.split(' ')[1] ?? 0);

    if (/transfer-encoding:\s*chunked/i.test(head)) {
      body = decodeChunked(body);
    }
    return { status, body };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.destroy();
  }
}

function decodeChunked(input: string): string {
  let out = '';
  let rest = input;
  for (;;) {
    const lineEnd = rest.indexOf('\r\n');
    if (lineEnd === -1) break;
    const size = parseInt(rest.slice(0, lineEnd), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    out += rest.slice(lineEnd + 2, lineEnd + 2 + size);
    rest = rest.slice(lineEnd + 2 + size + 2);
  }
  return out;
}
