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

  it('随机更换已保存环境指纹必须走独立白名单 IPC', () => {
    expect(IPC_CHANNELS).toContain('fingerprint:rotate');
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

  it('代理配置支持全量、链路和未保存草稿检测', () => {
    expect(IPC_CHANNELS).toEqual(expect.arrayContaining([
      'proxy:check',
      'proxy:checkMany',
      'proxy:checkRoute',
      'proxy:checkDraft',
    ]));
  });
});

describe('IPC 访问控制映射', () => {
  it('每条白名单通道都有明确访问级别，没有默认放行或遗漏', async () => {
    const { IPC_ACCESS_RULES, IPC_EVENT_ACCESS_RULES } = await import('../src/ipc-access.js');
    expect(Object.keys(IPC_ACCESS_RULES).sort()).toEqual([...IPC_CHANNELS].sort());
    expect(Object.keys(IPC_EVENT_ACCESS_RULES).sort()).toEqual([...IPC_EVENTS].sort());
    for (const channel of IPC_CHANNELS) expect(IPC_ACCESS_RULES[channel]).toBeDefined();
    for (const event of IPC_EVENTS) expect(IPC_EVENT_ACCESS_RULES[event]).toBeDefined();
  });

  it('敏感能力映射到最小权限，登录和本机能力不伪造成组织授权', async () => {
    const { IPC_ACCESS_RULES } = await import('../src/ipc-access.js');
    expect(IPC_ACCESS_RULES['profile:launch']).toEqual({ kind: 'resource', permission: 'profile:launch' });
    expect(IPC_ACCESS_RULES['profile:close']).toEqual({ kind: 'resource', permission: 'profile:stop' });
    expect(IPC_ACCESS_RULES['profile:deletePermanent']).toEqual({ kind: 'resource', permission: 'profile:delete' });
    expect(IPC_ACCESS_RULES['account:autofill']).toEqual({ kind: 'resource', permission: 'credential:use' });
    expect(IPC_ACCESS_RULES['account:upsert']).toEqual({ kind: 'resource', permission: 'credential:write' });
    expect(IPC_ACCESS_RULES['proxy:revealSecret']).toEqual({ kind: 'resource', permission: 'proxy:write' });
    expect(IPC_ACCESS_RULES['rpa:run']).toEqual({ kind: 'resource', permission: 'rpa:run' });
    expect(IPC_ACCESS_RULES['audit:list']).toEqual({ kind: 'resource', permission: 'audit:read' });
    expect(IPC_ACCESS_RULES['auth:login']).toEqual({ kind: 'public' });
    expect(IPC_ACCESS_RULES['sync:now']).toEqual({ kind: 'authenticated' });
    expect(IPC_ACCESS_RULES['kernel:configure']).toEqual({ kind: 'local' });
    const { IPC_EVENT_ACCESS_RULES } = await import('../src/ipc-access.js');
    expect(IPC_EVENT_ACCESS_RULES['rpa:progress']).toEqual({ kind: 'resource', permission: 'rpa:read' });
  });
});
