import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { ShadowEdgeError } from '@shadowedge/core';
import type { ProxyResourceRouteInput, ProxyTunnelTarget } from '@shadowedge/core';

export interface NormalizedProxyTarget {
  key: string;
  host: string;
  port: number;
  scheme: 'http' | 'https';
}

function invalid(message: string): never {
  throw new ShadowEdgeError('E_PROXY_INVALID', message);
}

export function normalizeProxyHost(value: string): string {
  const unbracketed = value.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!unbracketed || /[\s/?#@]/.test(unbracketed)) invalid('资源路由主机名格式无效');
  if (unbracketed.includes(':')) {
    if (isIP(unbracketed) !== 6) invalid('资源路由 IPv6 主机名格式无效');
    return unbracketed.toLowerCase();
  }
  const host = (domainToASCII(unbracketed) || unbracketed).toLowerCase();
  if (!host || host.length > 253 || !/^[a-z0-9._-]+$/.test(host)) invalid('资源路由主机名格式无效');
  return host;
}

/** HTTPS 中继只能看到 CONNECT 坐标，因此固定资源规则严格按 scheme + host + port 匹配。 */
export function normalizeProxyTarget(
  input: ProxyTunnelTarget | ProxyResourceRouteInput,
): NormalizedProxyTarget {
  const scheme = input.scheme ?? 'https';
  if (scheme !== 'http' && scheme !== 'https') invalid('资源路由仅支持 HTTP/HTTPS');
  const port = input.port ?? (scheme === 'https' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) invalid('资源路由端口无效');
  const host = normalizeProxyHost(input.host);
  return {
    key: `${scheme}://${isIP(host) === 6 ? `[${host}]` : host}:${port}`,
    host,
    port,
    scheme,
  };
}
