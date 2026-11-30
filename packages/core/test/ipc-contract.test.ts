import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS, IPC_EVENTS } from '../src/ipc.js';

describe('身份与配置绑定 IPC 契约', () => {
  it('白名单包含第一期认证和配置绑定通道', () => {
    expect(IPC_CHANNELS).toEqual(expect.arrayContaining([
      'auth:register',
      'auth:verifyEmail',
      'auth:resendVerification',
      'auth:login',
      'auth:logout',
      'auth:forgotPassword',
      'auth:resetPassword',
      'auth:getSession',
      'auth:getServerConfig',
      'auth:setServerConfig',
      'auth:checkServer',
      'configurationBinding:getStatus',
      'configurationBinding:bindCurrentWorkspace',
      'configurationBinding:unbindCurrentWorkspace',
      'configurationBinding:retry',
    ]));
    expect(IPC_EVENTS).toEqual(expect.arrayContaining([
      'auth:sessionChanged',
      'configurationBinding:changed',
    ]));
  });

  it('地理指纹纠偏只能通过白名单 IPC 获取代理建议', () => {
    expect(IPC_CHANNELS).toContain('fingerprint:resolveProxyOverrides');
  });

  it('白名单没有重复项，避免 preload 重复注册或覆盖处理器', () => {
    expect(new Set(IPC_CHANNELS).size).toBe(IPC_CHANNELS.length);
    expect(new Set(IPC_EVENTS).size).toBe(IPC_EVENTS.length);
  });

  it('固定资源路由只能通过环境白名单 IPC 管理', () => {
    expect(IPC_CHANNELS).toEqual(expect.arrayContaining([
      'profile:listProxyResourceRoutes',
      'profile:upsertProxyResourceRoute',
      'profile:deleteProxyResourceRoute',
    ]));
  });
});
