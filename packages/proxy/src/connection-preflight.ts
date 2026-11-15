import { isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { ShadowEdgeError } from '@shadowedge/core';
import type { TunnelTarget } from './tunnel.js';

/**
 * 只发送无凭据、无正文的 OPTIONS；收到任意合法 HTTP 响应头即证明传流路径可用。
 * 业务状态码不代表代理失败，证书错误和未收到响应头的断流才会拒绝该次探测。
 */
export async function probeConnection(
  socket: Socket,
  target: TunnelTarget,
  path: string,
  timeoutMs: number,
): Promise<void> {
  if (!path.startsWith('/') || /[\r\n]/.test(path) || /[\r\n]/.test(target.host)) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '连接预检目标不合法');
  }
  const secure = target.scheme !== 'http';
  const transport = secure ? tlsConnect({
    socket,
    servername: isIP(target.host) ? undefined : target.host,
    rejectUnauthorized: true,
    ALPNProtocols: ['http/1.1'],
  }) : socket;
  const authority = `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const cleanup = (): void => {
      transport.off('data', onData);
      transport.off('error', onError);
      transport.off('close', onClose);
      transport.off('secureConnect', send);
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      transport.destroy();
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error): void => { finish(error); };
    const onClose = (): void => {
      finish(new ShadowEdgeError('E_PROXY_UNREACHABLE', '连接预检在响应头前断开', { retryable: true }));
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      if (!buffer.includes('\r\n\r\n')) return;
      const statusLine = buffer.split('\r\n')[0] ?? '';
      if (!/^HTTP\/\d(?:\.\d)? \d{3}(?: |$)/.test(statusLine)) {
        finish(new ShadowEdgeError('E_PROXY_UNREACHABLE', '连接预检收到无效 HTTP 响应', { retryable: true }));
        return;
      }
      finish();
    };
    const send = (): void => {
      transport.write(
        `OPTIONS ${path} HTTP/1.1\r\nHost: ${authority}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      );
    };
    transport.setTimeout(timeoutMs, () => {
      finish(new ShadowEdgeError('E_PROXY_UNREACHABLE', `连接预检超时（${timeoutMs}ms）`, { retryable: true }));
    });
    transport.on('data', onData);
    transport.once('error', onError);
    transport.once('close', onClose);
    if (secure) transport.once('secureConnect', send);
    else send();
    transport.resume();
  });
}
