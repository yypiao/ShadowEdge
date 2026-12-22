import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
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

/** 代理管理、环境下拉和行内检测共用同一延迟文案。 */
export function proxyLatencyLabel(health: ProxyHealth | undefined): string | undefined {
  if (!health) return undefined;
  if (!health.reachable) {
    return health.latencyMs === undefined
      ? '超时'
      : `超时 ${Math.round(health.latencyMs)} ms`;
  }
  return health.latencyMs === undefined ? '延迟未知' : `延迟 ${Math.round(health.latencyMs)} ms`;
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

export function proxyEndpointLabel(proxy: ProxyCredential): string {
  return proxy.provider === 'clash-verge'
    ? 'Clash Verge 独立节点'
    : `${maskedHost(proxy.host)}:${proxy.port}`;
}

export function proxyNameLabel(proxy: ProxyCredential): string {
  return proxy.provider === 'clash-verge' ? proxy.externalRef ?? proxy.label : proxy.label;
}

function upstreamRouteLabel(proxies: ProxyCredential[], upstreamId: string): string {
  if (upstreamId === LOCAL_BACKUP_PROXY_ID) return '本地代理';
  return proxies.find((item) => item.id === upstreamId)?.label ?? '前置代理不可用';
}

export function proxyRouteLabel(proxy: ProxyCredential, proxies: ProxyCredential[] = [], upstreamId?: string): string {
  const exit = `${proxyNameLabel(proxy)} · ${proxyEndpointLabel(proxy)}`;
  if (!upstreamId) return exit;
  if (proxy.provider === 'clash-verge') return `${upstreamRouteLabel(proxies, upstreamId)} → ${exit}`;
  return `${proxy.label} · ${upstreamRouteLabel(proxies, upstreamId)} → ${proxyEndpointLabel(proxy)}`;
}

export function localProxyRouteLabel(proxies: ProxyCredential[] = [], upstreamId?: string): string {
  if (!upstreamId) return '本地代理 · 系统自动发现';
  return `本地代理 · ${upstreamRouteLabel(proxies, upstreamId)} → 系统自动发现`;
}
