import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileProxyStatus, ProxyHealth } from '@shadowedge/core';
import { ProxyRecoveryMonitor } from '../src/main/services/proxy-recovery.js';

const health = (reachable: boolean): ProxyHealth => ({
  proxyId: 'primary', checkedAt: new Date().toISOString(), reachable,
  exitIp: reachable ? '203.0.113.10' : undefined,
});
const status = (active: ProfileProxyStatus['active']): ProfileProxyStatus => ({
  profileId: 'profile', active, primaryProxyId: 'primary', backupProxyId: 'backup',
  switchedHostCount: active === 'primary' ? 0 : 1, routes: [],
});

describe('主代理后台恢复探测', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('备用期间披露恢复结果但不直接改变临时路由，主路由恢复后停止', async () => {
    const emitted: ProxyHealth[] = [];
    let active = true;
    const monitor = new ProxyRecoveryMonitor({
      checkPrimary: async () => health(true),
      emitHealth: (item) => emitted.push(item),
      isActive: () => active,
    }, 1000);
    monitor.update(status('partial-backup'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ proxyId: 'primary', reachable: true });

    monitor.update(status('primary'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(emitted).toHaveLength(1);
    active = false;
    monitor.close();
  });

  it('检查异常转成不可达健康事件，环境关闭后不再探测', async () => {
    const emitted: ProxyHealth[] = [];
    let active = true;
    let checks = 0;
    const monitor = new ProxyRecoveryMonitor({
      checkPrimary: async () => { checks += 1; throw new Error('controlled failure'); },
      emitHealth: (item) => emitted.push(item),
      isActive: () => active,
    }, 1000);
    monitor.update(status('unavailable'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(emitted[0]).toMatchObject({ reachable: false, error: 'controlled failure' });
    active = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(checks).toBe(1);
    monitor.close();
  });

  it('显式停止和总关闭都会回收定时器', async () => {
    let checks = 0;
    const monitor = new ProxyRecoveryMonitor({
      checkPrimary: async () => { checks += 1; return health(true); },
      emitHealth: () => undefined,
      isActive: () => true,
    }, 1000);
    monitor.update(status('backup'));
    monitor.stopProfile('profile');
    await vi.advanceTimersByTimeAsync(2000);
    expect(checks).toBe(0);
    monitor.update(status('backup'));
    monitor.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(checks).toBe(0);
  });

  it('只有固定资源分流时不启动主代理故障恢复探测', async () => {
    let checks = 0;
    const monitor = new ProxyRecoveryMonitor({
      checkPrimary: async () => { checks += 1; return health(true); },
      emitHealth: () => undefined,
      isActive: () => true,
    }, 1000);
    monitor.update({
      ...status('partial-backup'),
      routes: [{
        profileId: 'profile', scope: 'host', host: 'cdn.example.com', active: 'backup',
        changedAt: new Date().toISOString(), kind: 'fixed-resource', pinnedForSession: true,
      }],
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(checks).toBe(0);
    monitor.close();
  });
});
