import type { ProfileProxyStatus, ProxyHealth } from '@shadowedge/core';

export interface ProxyRoutePresentation {
  primaryRecovered: boolean;
  label?: string;
  tone: 'warning' | 'recovery';
}

/**
 * 健康探测与固定路由是两条时间线：只有更新的主代理探测才能推翻旧故障的展示结论，
 * 但不能在这里修改路由，否则会把“可切回”误做成自动重放或换路。
 */
export function presentProxyRoute(
  route: ProfileProxyStatus,
  primaryHealth: ProxyHealth | undefined,
): ProxyRoutePresentation {
  if (route.active === 'primary') return { primaryRecovered: false, tone: 'warning' };

  const checkedAt = primaryHealth ? Date.parse(primaryHealth.checkedAt) : Number.NaN;
  const latestRouteChange = route.routes.reduce((latest, item) => {
    const changedAt = Date.parse(item.changedAt);
    return Number.isFinite(changedAt) ? Math.max(latest, changedAt) : latest;
  }, 0);
  const primaryRecovered = primaryHealth?.reachable === true
    && Number.isFinite(checkedAt)
    && checkedAt >= latestRouteChange;

  if (primaryRecovered) {
    const label = route.active === 'unavailable'
      ? '主代理最近探测可用，当前故障路由待切回'
      : route.active === 'partial-backup'
        ? '部分资源使用备用代理；主代理可切回'
        : '备用代理生效中；主代理可切回';
    return { primaryRecovered, label, tone: 'recovery' };
  }

  const label = route.active === 'partial-backup'
    ? '部分资源使用备用代理'
    : route.active === 'backup'
      ? '已启用备用代理'
      : '主备代理均不可用';
  return { primaryRecovered, label, tone: 'warning' };
}
