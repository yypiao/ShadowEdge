import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';

export type ProxyStatusFilter = 'all' | 'healthy' | 'unavailable' | 'unchecked';
export type ProxyHealthStatus = Exclude<ProxyStatusFilter, 'all'>;

export interface ProxyFilters {
  keyword: string;
  status: ProxyStatusFilter;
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
  return proxies.filter((proxy) => {
    if (filters.status !== 'all' && proxyHealthStatus(healthById[proxy.id]) !== filters.status) {
      return false;
    }
    if (!keyword) return true;
    const health = healthById[proxy.id];
    const endpoint = `${proxy.host}:${proxy.port}`;
    const urlEndpoint = proxy.host.includes(':') ? `[${proxy.host}]:${proxy.port}` : endpoint;
    const searchable = [
      proxy.label,
      proxy.host,
      String(proxy.port),
      endpoint,
      urlEndpoint,
      `${proxy.protocol}://${urlEndpoint}`,
      proxy.protocol,
      proxy.externalRef ?? '',
      health?.exitIp ?? '',
      ...(usageByProxy?.get(proxy.id)?.environmentNames ?? []),
    ].join('\n').toLocaleLowerCase();
    return searchable.includes(keyword);
  });
}
