import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { ShadowEdgeError } from '@shadowedge/core';
import { connectDirect, createTunnelConnector, type TunnelTarget, type UpstreamHop } from './tunnel.js';

/**
 * 本地代理中继网关（T8）。
 * Chromium 不支持 SOCKS5 认证、也不支持代理链；每个环境启动时在 127.0.0.1 起一个
 * 无认证的临时 HTTP 代理，把流量经 openTunnel（可双跳）转发到真实代理出口。
 */

export interface RelayProxy {
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface RelayOptions {
  /** 显式固定上级链路；设置后不做直连探测。 */
  upstream?: UpstreamHop;
  /** 完整前置链，按入口 → 出口前一跳排序。 */
  upstreams?: UpstreamHop[];
  /** 直连代理失败时才启用的自动本地链路。 */
  fallbackUpstream?: UpstreamHop;
  /** 高级路由入口；环回/内网直连仍优先，调用方负责主备建连与安全重试。 */
  tunnel?: (target: TunnelTarget) => Promise<Socket>;
  /** 隧道超时。浏览器并发建连多，给足余量避免慢出口误杀。 */
  timeoutMs?: number;
}

export interface RelayHandle {
  port: number;
  /** 给 Chromium 的 --proxy-server 值。 */
  server: string;
  close(): Promise<void>;
}

/** 环回与内网地址直连，不走隧道——否则浏览器访问本机服务会绕地球一圈。 */
function isDirectHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/^127\./.test(host) || host === '::1') return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

interface ParsedHead {
  method: string;
  target: string;
  raw: string;
  rest: Buffer;
}

function parseConnectAuthority(authority: string): TunnelTarget {
  let host: string;
  let portText = '443';
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']');
    if (closing < 0)
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', 'CONNECT IPv6 地址缺少右括号');
    host = authority.slice(1, closing);
    const suffix = authority.slice(closing + 1);
    if (suffix) {
      if (!suffix.startsWith(':'))
        throw new ShadowEdgeError('E_PROXY_UNREACHABLE', 'CONNECT 地址格式无效');
      portText = suffix.slice(1);
    }
  } else {
    const firstColon = authority.indexOf(':');
    const lastColon = authority.lastIndexOf(':');
    if (firstColon !== lastColon) {
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', 'CONNECT IPv6 地址必须使用方括号');
    }
    host = firstColon < 0 ? authority : authority.slice(0, firstColon);
    if (firstColon >= 0) portText = authority.slice(firstColon + 1);
  }
  const port = Number(portText);
  if (!host || !/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ShadowEdgeError('E_PROXY_UNREACHABLE', 'CONNECT 主机或端口无效');
  }
  return { host, port, scheme: 'https' };
}

function readHead(socket: Socket): Promise<ParsedHead> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      const sep = buf.indexOf('\r\n\r\n');
      if (sep !== -1) {
        socket.off('data', onData);
        // 上游建连期间若继续保持 flowing，稍后到达的正文会在没有监听器时丢失。
        // head.rest 只保留与头部同批到达的字节，其余数据由 pipe 建立后恢复读取。
        socket.pause();
        const raw = buf.subarray(0, sep + 4).toString('latin1');
        const [method = '', target = ''] = raw.split('\r\n')[0]!.split(' ');
        resolve({ method, target, raw, rest: buf.subarray(sep + 4) });
      } else if (Buffer.concat(chunks).length > 65536) {
        reject(new Error('请求头过大'));
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

export async function startRelay(
  proxy?: RelayProxy,
  options: RelayOptions = {},
): Promise<RelayHandle> {
  const timeoutMs = options.timeoutMs ?? 30000;

  const tunnel = proxy
    ? createTunnelConnector(
      { ...proxy },
      {
        timeoutMs,
        upstream: options.upstream,
        upstreams: options.upstreams,
        fallbackUpstream: options.fallbackUpstream,
      },
    )
    : undefined;
  const openUpstream = (target: TunnelTarget): Promise<Socket> =>
    isDirectHost(target.host)
      ? new Promise((resolve, reject) => {
          const s = netConnect(target.port, target.host);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        })
      : options.tunnel
        ? options.tunnel(target)
        : tunnel ? tunnel(target) : connectDirect(target, { timeoutMs });

  const clients = new Set<Socket>();
  const upstreams = new Set<Socket>();
  const attachUpstream = (client: Socket, upstream: Socket): boolean => {
    if (client.destroyed) {
      upstream.destroy();
      return false;
    }
    upstreams.add(upstream);
    upstream.once('close', () => upstreams.delete(upstream));
    client.once('close', () => upstream.destroy());
    upstream.once('error', () => client.destroy());
    client.once('error', () => upstream.destroy());
    return true;
  };
  const server: Server = createServer((client: Socket) => {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    void (async () => {
      try {
        const head = await readHead(client);

        if (head.method.toUpperCase() === 'CONNECT') {
          const upstream = await openUpstream(parseConnectAuthority(head.target));
          if (!attachUpstream(client, upstream)) return;
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
          if (head.rest.length > 0) upstream.write(head.rest);
          client.pipe(upstream).pipe(client);
          client.resume();
          return;
        }

        // 普通 HTTP 请求：request-line 是绝对 URI，转 origin-form 后转发到 80 端口
        const url = new URL(head.target);
        if (url.protocol !== 'http:')
          throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '普通代理请求仅支持 HTTP');
        const port = Number(url.port || 80);
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const upstream = await openUpstream({ host, port, scheme: 'http' });
        if (!attachUpstream(client, upstream)) return;
        const originForm = url.pathname + url.search;
        const rewritten = head.raw
          .replace(`${head.method} ${head.target} `, `${head.method} ${originForm} `)
          .replace(/proxy-(?:authorization|connection):[^\r\n]*\r\n/gi, '');
        upstream.write(rewritten);
        if (head.rest.length > 0) upstream.write(head.rest);
        client.pipe(upstream).pipe(client);
        client.resume();
      } catch (error) {
        if (!client.destroyed) {
          client.write(
            `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nrelay: ${(error as Error).message}`,
          );
          client.end();
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  if (!port) {
    server.close();
    throw new ShadowEdgeError('E_INTERNAL', '中继网关未能分配到本地端口');
  }

  return {
    port,
    server: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        // 主动断开存量连接，否则管道长连接会让 close 回调悬挂
        for (const client of clients) client.destroy();
        for (const upstream of upstreams) upstream.destroy();
        server.close(() => resolve());
      }),
  };
}
