import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';

export type ProxyStatusFilter = 'all' | 'healthy' | 'unavailable' | 'unchecked';
export type ProxyHealthStatus = Exclude<ProxyStatusFilter, 'all'>;
export type ProxySourceFilter = 'all' | 'clash-verge' | 'manual';
export type ProxySource = Exclude<ProxySourceFilter, 'all'>;

export interface ProxyFilters {
  keyword: string;
  status: ProxyStatusFilter;
  source?: ProxySourceFilter;
}

export function parseProxyStatusFilter(value: string): ProxyStatusFilter {
  switch (value) {
    case 'healthy':
    case 'unavailable':
    case 'unchecked':
      return value;
    default:
      return 'all';
  }
}

export function parseProxySourceFilter(value: string): ProxySourceFilter {
  switch (value) {
    case 'clash-verge':
    case 'manual':
      return value;
    default:
      return 'all';
  }
}

export function proxySource(proxy: Pick<ProxyCredential, 'provider'>): ProxySource {
  return proxy.provider === 'clash-verge' ? 'clash-verge' : 'manual';
}

export function proxySourceLabel(proxy: Pick<ProxyCredential, 'provider'>): string {
  return proxySource(proxy) === 'clash-verge' ? '本地 Clash' : '手动配置';
}

export function proxyHealthStatus(health: ProxyHealth | undefined): ProxyHealthStatus {
  if (!health) return 'unchecked';
  return health.reachable ? 'healthy' : 'unavailable';
}

export function filterProxies(
  proxies: readonly ProxyCredential[],
  healthById: Readonly<Record<string, ProxyHealth>>,
  filters: ProxyFilters,
  usageByProxy?: ReadonlyMap<string, { environmentNames: readonly string[] }>,
): ProxyCredential[] {
  const keyword = filters.keyword.trim().toLocaleLowerCase();
  const sourceFilter = filters.source ?? 'all';
  return proxies.filter((proxy) => {
    if (sourceFilter !== 'all' && proxySource(proxy) !== sourceFilter) {
      return false;
    }
    if (filters.status !== 'all' && proxyHealthStatus(healthById[proxy.id]) !== filters.status) {
      return false;
    }
    if (!keyword) return true;
    const health = healthById[proxy.id];
    const endpoint = `${proxy.host}:${proxy.port}`;
    const urlEndpoint = proxy.host.includes(':') ? `[${proxy.host}]:${proxy.port}` : endpoint;
    const sourceKeywords = proxySource(proxy) === 'clash-verge'
      ? ['本地 clash', 'clash', 'clash-verge', 'clash verge', 'clash-verge.yaml']
      : ['手动配置', '手动', 'manual'];
    const searchable = [
      proxy.label,
      proxy.host,
      String(proxy.port),
      endpoint,
      urlEndpoint,
      `${proxy.protocol}://${urlEndpoint}`,
      proxy.protocol,
      proxy.externalRef ?? '',
      ...sourceKeywords,
      ...proxy.tags,
      health?.exitIp ?? '',
      ...(usageByProxy?.get(proxy.id)?.environmentNames ?? []),
    ].join('\n').toLocaleLowerCase();
    return searchable.includes(keyword);
  });
}
