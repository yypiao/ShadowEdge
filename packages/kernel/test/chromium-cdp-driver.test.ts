import { describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import {
  ChromiumCdpDriver,
  browserChildEnvironment,
  encodeFingerprintPortrait,
  nativeTabRoutingError,
  replaceWindowNameWithProxyLabel,
  resolveKernelExecutable,
  nativeProxyStatusUpdate,
  proxyChainLaunchArgs,
} from '../src/drivers/chromium-cdp.js';
import type { KernelDriver, RunningInstance } from '../src/driver.js';

function makeSpec(): Parameters<KernelDriver['launch']>[0] {
  const now = new Date().toISOString();
  const profile: BrowserProfile = {
    id: 'p1',
    orgId: 'local',
    name: 't',
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: 'chromium-cdp-test' }),
    ownerId: 'local-user',
    sharedWith: [],
    storage: { userDataDir: 'profiles/p1' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
  return { profile, options: { profileId: 'p1' }, routeDisplay: { hasProxy: false } };
}

describe('chromium-cdp 驱动', () => {
  it('原生线路状态使用当前生效出口，并保留用户配置名称与地址', () => {
    const display = {
      hasProxy: true,
      primaryLabel: '英国 3 · 宁波',
      primaryAddress: '115.238.144.149:9998',
      backupLabel: 'AWS 日本 10',
      backupAddress: '192.0.2.10:8080',
      primaryExitIp: '203.0.113.10',
    };
    const base = {
      profileId: 'p1', primaryProxyId: 'primary', backupProxyId: 'backup',
      switchedHostCount: 0, routes: [],
    };
    expect(nativeProxyStatusUpdate({ ...base, active: 'primary' }, display)).toMatchObject({
      active: 'primary', exitIp: '203.0.113.10', primaryLabel: '英国 3 · 宁波',
      primaryAddress: '115.238.144.149:9998', backupLabel: 'AWS 日本 10',
    });
    expect(nativeProxyStatusUpdate({
      ...base, active: 'backup', switchedHostCount: 1,
      routes: [{
        profileId: 'p1', scope: 'profile', active: 'backup', backupProxyId: 'backup',
        changedAt: new Date().toISOString(), kind: 'temporary-profile', pinnedForSession: false,
        backupExitIp: '198.51.100.20',
      }],
    }, display)).toMatchObject({ active: 'backup', exitIp: '198.51.100.20' });
    expect(nativeProxyStatusUpdate({ ...base, active: 'partial-backup' }, display).exitIp).toBeUndefined();
    expect(nativeProxyStatusUpdate({ ...base, active: 'unavailable' }, display).exitIp).toBeUndefined();
    expect(nativeProxyStatusUpdate(
      { ...base, active: 'primary' }, { ...display, hasProxy: false },
    ).exitIp).toBeUndefined();
  });

  it('resolveKernelExecutable：路径不存在时返回 undefined 走回退', () => {
    const configured = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
    delete process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
    try {
      expect(resolveKernelExecutable('/nonexistent/Chromium')).toBeUndefined();
      expect(resolveKernelExecutable()).toBeUndefined();
      expect(resolveKernelExecutable('/bin/sh')).toBe('/bin/sh');
    } finally {
      if (configured === undefined) delete process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
      else process.env.SHADOWEDGE_KERNEL_EXECUTABLE = configured;
    }
  });

  it('可执行路径解析器接收当前环境，支持按固定版本选择', () => {
    const spec = makeSpec();
    spec.profile.kernelVersion = '156.0.0.0';
    expect(resolveKernelExecutable(
      (profile) => profile?.kernelVersion === spec.profile.kernelVersion ? '/bin/sh' : '/nonexistent',
      spec.profile,
    )).toBe('/bin/sh');
  });

  it('业务浏览器环境不继承本机数据 KEK', () => {
    const environment = browserChildEnvironment({
      SHADOWEDGE_KEK: 'must-not-leak',
      SHADOWEDGE_KERNEL_EXECUTABLE: '/tmp/Chromium',
      PATH: '/usr/bin',
      OPTIONAL_UNDEFINED: undefined,
    });
    expect(environment).toEqual({
      SHADOWEDGE_KERNEL_EXECUTABLE: '/tmp/Chromium',
      PATH: '/usr/bin',
    });
    expect(JSON.stringify(environment)).not.toContain('must-not-leak');
  });

  it('encodeFingerprintPortrait：base64-JSON 与内核 0001 校验口径一致', () => {
    const spec = makeSpec();
    const decoded = JSON.parse(
      Buffer.from(encodeFingerprintPortrait(spec), 'base64').toString('utf8'),
    );
    expect(decoded).toEqual(JSON.parse(JSON.stringify(spec.profile.fingerprint)));
  });

  it('代理环境移除旧窗口名开关，避免旧内核显示可绕过代理的直连菜单', () => {
    expect(replaceWindowNameWithProxyLabel([
      '--window-name=英国 EN3',
      '--window-name', 'caller-override',
      '--disable-quic',
    ], '英国 EN3')).toEqual([
      '--disable-quic',
      '--shadowedge-window-label=英国 EN3',
    ]);
  });

  it('内核拒绝直连的 CDP 错误转换为统一禁止直连错误码', () => {
    const error = nativeTabRoutingError(new Error(
      'Protocol error (Page.setShadowEdgeTabProxyMode): Direct network access is disabled by the proxy policy',
    ));
    expect(error).toMatchObject({
      name: 'ShadowEdgeError',
      code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
      retryable: false,
    });
  });

  it('未知 CDP 路由错误保留可重试语义', () => {
    expect(nativeTabRoutingError(new Error('socket closed'))).toMatchObject({
      code: 'E_KERNEL_NETWORK_ROUTING_FAILED',
      retryable: true,
    });
  });

  it('主备锁定中继转换为内核启动参数', () => {
    expect(proxyChainLaunchArgs({
      primary: 'http://127.0.0.1:41001',
      backup: 'http://127.0.0.1:41002/',
    })).toEqual([
      '--shadowedge-primary-proxy-port=41001',
      '--shadowedge-backup-proxy-port=41002',
    ]);
    expect(proxyChainLaunchArgs()).toEqual([]);
  });

  it('拒绝可能改变内核命令行语义的非本机中继地址', () => {
    for (const server of [
      'http://192.0.2.1:41001',
      'http://user:pass@127.0.0.1:41001',
      'http://127.0.0.1:41001/path',
      'socks5://127.0.0.1:41001',
      'not-a-url',
    ]) {
      expect(() => proxyChainLaunchArgs({
        primary: server, backup: 'http://127.0.0.1:41002',
      })).toThrow('本机代理中继');
    }
  });

  it('旧内核不认识主备模式时给出明确的升级提示', () => {
    expect(nativeTabRoutingError(new Error(
      'Protocol error (Page.setShadowEdgeTabProxyMode): Invalid mode',
    ))).toMatchObject({
      code: 'E_KERNEL_CAPABILITY_UNSUPPORTED',
      retryable: false,
    });
  });

  it('锁定链路不可用时明确不可重试且不会换路', () => {
    expect(nativeTabRoutingError(new Error(
      'The selected proxy chain is unavailable',
    ))).toMatchObject({
      code: 'E_KERNEL_NETWORK_ROUTING_FAILED',
      retryable: false,
      message: expect.stringContaining('未切换到另一链路或本地网络'),
    });
  });

  it('内核缺失时回退并显式标记 kernelUsed', async () => {
    const stubInstance: RunningInstance = {
      profileId: 'p1',
      pid: 0,
      startedAt: new Date().toISOString(),
      onExit: () => undefined,
      close: async () => {},
    };
    const stubDriver: KernelDriver = {
      name: 'patchright-chromium',
      launch: async () => stubInstance,
    };
    const driver = new ChromiumCdpDriver({
      executablePath: '/nonexistent/Chromium',
      fallbackDriver: stubDriver,
    });
    const instance = await driver.launch(makeSpec());
    expect(instance.kernelUsed).toBe('patchright-chromium');
  });

  it('函数形式回退策略支持运行时切换', async () => {
    let allowFallback = true;
    const stubInstance: RunningInstance = {
      profileId: 'p1',
      pid: 0,
      startedAt: new Date().toISOString(),
      onExit: () => undefined,
      close: async () => {},
    };
    const fallbackDriver: KernelDriver = {
      name: 'patchright-chromium',
      launch: async () => stubInstance,
    };
    const driver = new ChromiumCdpDriver({
      executablePath: () => '/nonexistent/Chromium',
      fallbackToPatchright: () => allowFallback,
      fallbackDriver,
    });
    await expect(driver.launch(makeSpec())).resolves.toMatchObject({
      kernelUsed: 'patchright-chromium',
    });
    allowFallback = false;
    await expect(driver.launch(makeSpec())).rejects.toMatchObject({
      code: 'E_KERNEL_LAUNCH_FAILED',
    });
  });

  it('回退禁用且内核缺失时抛 E_KERNEL_LAUNCH_FAILED', async () => {
    const driver = new ChromiumCdpDriver({
      executablePath: '/nonexistent/Chromium',
      fallbackToPatchright: false,
    });
    await expect(driver.launch(makeSpec())).rejects.toMatchObject({
      code: 'E_KERNEL_LAUNCH_FAILED',
    });
  });
});
