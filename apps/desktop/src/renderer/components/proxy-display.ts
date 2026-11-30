import type { ProxyCredential } from '@shadowedge/core';
import { LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';

export function proxyTypeLabel(proxy: ProxyCredential): string | undefined {
  return proxy.provider === 'clash-verge' && proxy.tags[0] === 'clash-verge'
    ? proxy.tags[1]
    : undefined;
}

export function proxyOptionLabel(
  proxy: ProxyCredential,
  showProtocol = true,
): string {
  if (proxy.provider === 'clash-verge') {
    return `${proxy.externalRef ?? proxy.label} · Clash Verge${proxyTypeLabel(proxy) ? ` · ${proxyTypeLabel(proxy)}` : ''}`;
  }
  const exit = `${showProtocol ? `${proxy.protocol}://` : ''}${proxy.host}:${proxy.port}`;
  return `${proxy.label} · ${exit}`;
}

function maskedHost(host: string): string {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.');
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (host.includes(':')) return `${host.slice(0, 4)}…`;
  const labels = host.split('.');
  if (labels.length < 2 || labels[0]!.length <= 3) return host;
  return `${labels[0]!.slice(0, 2)}***.${labels.slice(1).join('.')}`;
}

function upstreamRouteLabel(proxies: ProxyCredential[], upstreamId: string): string {
  if (upstreamId === LOCAL_BACKUP_PROXY_ID) return '本地代理';
  return proxies.find((item) => item.id === upstreamId)?.label ?? '前置代理不可用';
}

export function proxyRouteLabel(proxy: ProxyCredential, proxies: ProxyCredential[] = [], upstreamId?: string): string {
  if (proxy.provider === 'clash-verge') {
    const exit = `${proxy.externalRef ?? proxy.label} · Clash Verge 独立节点`;
    if (!upstreamId) return exit;
    return `${upstreamRouteLabel(proxies, upstreamId)} → ${exit}`;
  }
  const exit = `${maskedHost(proxy.host)}:${proxy.port}`;
  if (!upstreamId) return `${proxy.label} · ${exit}`;
  return `${proxy.label} · ${upstreamRouteLabel(proxies, upstreamId)} → ${exit}`;
}

export function localProxyRouteLabel(proxies: ProxyCredential[] = [], upstreamId?: string): string {
  if (!upstreamId) return '本地代理 · 系统自动发现';
  return `本地代理 · ${upstreamRouteLabel(proxies, upstreamId)} → 系统自动发现`;
}
