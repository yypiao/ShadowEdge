import { describe, expect, it } from 'vitest';
import type { ProfileProxyStatus } from '@shadowedge/core';
import { proxyStatusTitle } from '../src/proxy-status-banner.js';

function status(active: ProfileProxyStatus['active']): ProfileProxyStatus {
  return {
    profileId: 'profile', active, primaryProxyId: 'primary', backupProxyId: 'backup',
    backupExitStatus: 'verified', switchedHostCount: active === 'primary' ? 0 : 1,
    routes: active === 'primary' ? [] : [{
      profileId: 'profile', scope: 'host', host: 'video.test', active: 'backup', backupProxyId: 'backup',
      changedAt: new Date().toISOString(), kind: 'temporary-host', pinnedForSession: false,
      backupExitIp: '198.51.100.20',
    }],
  };
}

describe('代理标签页状态', () => {
  it('整体备用与主备不可用显示不同的紧凑标题', () => {
    expect(proxyStatusTitle(status('backup'))).toBe('⚠ 备用代理');
    expect(proxyStatusTitle(status('unavailable'))).toBe('⚠ 代理不可用');
  });

  it('主代理与正常资源分流不修改网站标题', () => {
    expect(proxyStatusTitle(status('primary'))).toBe('');
    expect(proxyStatusTitle(status('partial-backup'))).toBe('');
  });

  it('出口 IP 探测进度不改变标题，详细证据留在主应用', () => {
    expect(proxyStatusTitle({ ...status('backup'), backupExitStatus: 'checking' })).toBe('⚠ 备用代理');
    expect(proxyStatusTitle({ ...status('backup'), backupExitStatus: 'retry-scheduled' })).toBe('⚠ 备用代理');
  });
});
