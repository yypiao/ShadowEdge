import { describe, expect, it } from 'vitest';
import type { ProfileProxyStatus, ProxyHealth, ProxyRouteState } from '@shadowedge/core';
import { presentProxyRoute } from '../src/renderer/components/proxy-route-presentation.js';

const ROUTE_CHANGED_AT = '2026-11-12T10:00:00.000Z';

function route(active: ProfileProxyStatus['active'], changedAt = ROUTE_CHANGED_AT): ProfileProxyStatus {
  const decision: ProxyRouteState = {
    profileId: 'profile-1',
    scope: 'profile',
    active: active === 'partial-backup' ? 'backup' : active === 'primary' ? 'primary' : active,
    reason: active === 'unavailable' ? 'BACKUP_PROXY_FAILED' : 'PRIMARY_PROXY_CONNECT_FAILED',
    changedAt,
    kind: 'temporary-profile',
    pinnedForSession: false,
  };
  return {
    profileId: 'profile-1',
    active,
    primaryProxyId: 'primary-1',
    backupProxyId: 'backup-1',
    switchedHostCount: active === 'primary' ? 0 : 1,
    routes: [decision],
  };
}

function health(reachable: boolean, checkedAt: string): ProxyHealth {
  return {
    proxyId: 'primary-1',
    reachable,
    checkedAt,
    exitIp: reachable ? '203.0.113.10' : undefined,
    latencyMs: reachable ? 100 : undefined,
  };
}

describe('代理路由与健康探测的统一展示', () => {
  it('主备故障后收到更新的主代理可用探测，只提示待切回', () => {
    const result = presentProxyRoute(
      route('unavailable'),
      health(true, '2026-11-12T10:01:00.000Z'),
    );
    expect(result).toEqual({
      primaryRecovered: true,
      label: '主代理最近探测可用，当前故障路由待切回',
      tone: 'recovery',
    });
    expect(result.label).not.toContain('主备代理均不可用');
  });

  it('主代理探测早于故障决策时保留主备不可用提示', () => {
    const result = presentProxyRoute(
      route('unavailable'),
      health(true, '2026-11-12T09:59:00.000Z'),
    );
    expect(result).toMatchObject({
      primaryRecovered: false,
      label: '主备代理均不可用',
      tone: 'warning',
    });
  });

  it.each(['backup', 'partial-backup'] as const)('%s 路由保留备用语义并提示主代理可切回', (active) => {
    const result = presentProxyRoute(
      route(active),
      health(true, '2026-11-12T10:01:00.000Z'),
    );
    expect(result.primaryRecovered).toBe(true);
    expect(result.label).toContain('备用代理');
    expect(result.label).toContain('主代理可切回');
  });

  it('没有健康数据时不猜测恢复，保持原故障提示', () => {
    expect(presentProxyRoute(route('unavailable'), undefined)).toEqual({
      primaryRecovered: false,
      label: '主备代理均不可用',
      tone: 'warning',
    });
  });

  it('主路由不展示故障或恢复提示', () => {
    expect(presentProxyRoute(route('primary'), undefined)).toEqual({
      primaryRecovered: false,
      tone: 'warning',
    });
  });

  it('无效探测时间不能覆盖故障结论', () => {
    expect(presentProxyRoute(route('unavailable'), health(true, 'invalid'))).toMatchObject({
      primaryRecovered: false,
      label: '主备代理均不可用',
    });
  });

  it('只有固定资源分流时不显示主代理恢复或切回提示', () => {
    const fixed = route('partial-backup');
    fixed.routes = [{
      ...fixed.routes[0]!, scope: 'host', host: 'cdn.example.com', kind: 'fixed-resource',
      reason: 'RESOURCE_REQUIRES_BACKUP', pinnedForSession: true,
    }];
    expect(presentProxyRoute(fixed, health(true, '2026-11-12T10:01:00.000Z'))).toEqual({
      primaryRecovered: false, label: '部分固定资源使用备用代理', tone: 'warning',
    });
  });
});
