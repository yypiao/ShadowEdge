import { describe, expect, it } from 'vitest';
import type { ProfileProxyStatus } from '@shadowedge/core';
import { proxyStatusMessage } from '../src/proxy-status-banner.js';

function status(backupExitStatus?: ProfileProxyStatus['backupExitStatus'], exitIp?: string): ProfileProxyStatus {
  return {
    profileId: 'profile', active: 'partial-backup', primaryProxyId: 'primary', backupProxyId: 'backup',
    backupExitStatus, switchedHostCount: 1,
    routes: [{
      profileId: 'profile', scope: 'host', host: 'video.test', active: 'backup', backupProxyId: 'backup',
      changedAt: new Date().toISOString(), pinnedForSession: true, backupExitIp: exitIp,
    }],
  };
}

describe('代理顶部状态文案', () => {
  it('区分检查中、失败后台重试和已验证出口', () => {
    expect(proxyStatusMessage(status('checking'))).toContain('备用 IP 确认中');
    expect(proxyStatusMessage(status('retry-scheduled'))).toContain('备用 IP 暂未确认 · 后台重试中');
    expect(proxyStatusMessage(status('retry-scheduled'))).not.toContain('IP 确认中');
    expect(proxyStatusMessage(status('verified', '198.51.100.20'))).toContain('备用 IP：198.51.100.20');
  });

  it('主备失败优先展示不可用状态，不伪装为出口确认中', () => {
    expect(proxyStatusMessage({ ...status('retry-scheduled'), active: 'unavailable' }))
      .toBe('⚠ 主备代理均无法连接，请检查代理链路并重启环境');
  });
});
