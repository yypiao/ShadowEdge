import type { ProfileProxyStatus, ProxyHealth } from '@shadowedge/core';

export interface ProxyRoutePresentation {
  primaryRecovered: boolean;
  label?: string;
  tone: 'warning' | 'recovery';
}

/**
 * 健康探测与临时故障是两条时间线；固定资源规则不产生“可切回”提示。
 */
export function presentProxyRoute(
  route: ProfileProxyStatus,
  primaryHealth: ProxyHealth | undefined,
): ProxyRoutePresentation {
  if (route.active === 'primary') return { primaryRecovered: false, tone: 'warning' };

  const temporaryRoutes = route.routes.filter((item) => item.kind !== 'fixed-resource');
  if (route.routes.length > 0 && temporaryRoutes.length === 0) {
    return { primaryRecovered: false, label: '部分固定资源使用备用代理', tone: 'warning' };
  }

  const checkedAt = primaryHealth ? Date.parse(primaryHealth.checkedAt) : Number.NaN;
  const latestRouteChange = temporaryRoutes.reduce((latest, item) => {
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

export interface ConnectionDistribution {
  primary: number;
  backup: number;
  total: number;
  primaryPercent: number;
  backupPercent: number;
  showPercentages: boolean;
}

/** 小样本只展示原始计数，避免把少量连接放大成误导性的百分比。 */
export function presentConnectionDistribution(
  stats: ProfileProxyStatus['connectionStats'],
): ConnectionDistribution | undefined {
  if (!stats) return undefined;
  const total = stats.primary + stats.backup;
  if (total <= 0) return undefined;
  const primaryPercent = Math.round((stats.primary / total) * 100);
  return {
    primary: stats.primary,
    backup: stats.backup,
    total,
    primaryPercent,
    backupPercent: 100 - primaryPercent,
    showPercentages: total >= 20,
  };
}
