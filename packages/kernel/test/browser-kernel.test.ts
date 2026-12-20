import { describe, expect, it, vi } from 'vitest';
import { LOCAL_BACKUP_PROXY_ID, type BrowserProcessExit, type BrowserProfile, type ProfileProxyStatus } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import type { Page } from 'patchright';
import { BrowserKernel } from '../src/index.js';
import type { KernelDriver, RunningInstance } from '../src/driver.js';

function makeProfile(id = 'lifecycle'): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id,
    orgId: 'local',
    name: id,
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: `lifecycle-${id}` }),
    ownerId: 'local',
    sharedWith: [],
    storage: { userDataDir: `profiles/${id}` },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

function makeDriver(profileId = 'lifecycle') {
  let exitListener: (() => void) | undefined;
  let closeCalls = 0;
  const instance: RunningInstance = {
    profileId,
    pid: 321,
    startedAt: new Date().toISOString(),
    onExit: (listener) => {
      exitListener = listener;
    },
    close: async () => {
      closeCalls += 1;
    },
  };
  const driver: KernelDriver = { name: 'test-driver', launch: async () => instance };
  return {
    driver,
    instance,
    get closeCalls() {
      return closeCalls;
    },
    emitExit: () => exitListener?.(),
  };
}

describe('BrowserKernel 生命周期', () => {
  it('启动规格携带用户配置的主备线路名称、地址和实测主出口', async () => {
    let captured: Parameters<KernelDriver['launch']>[0] | undefined;
    const state = makeDriver('route-display');
    const driver: KernelDriver = {
      name: 'capture-route-display',
      launch: async (spec) => {
        captured = spec;
        return state.driver.launch(spec);
      },
    };
    const kernel = new BrowserKernel({
      drivers: [driver],
      resolveProxy: async (_profileId, proxyId) => ({
        protocol: 'http', host: proxyId === 'primary' ? '192.0.2.1' : '192.0.2.2',
        port: proxyId === 'primary' ? 8001 : 8002,
        label: proxyId === 'primary' ? '英国 3 · 宁波' : 'AWS 日本 10',
      }),
    });
    const profile = {
      ...makeProfile('route-display'), proxyId: 'primary', backupProxyId: 'backup',
      proxyFailover: { enabled: true },
    };
    await kernel.launch(profile, { profileId: profile.id, primaryExitIp: '203.0.113.10' });
    expect(captured?.routeDisplay).toEqual({
      hasProxy: true,
      primaryLabel: '英国 3 · 宁波', primaryAddress: '192.0.2.1:8001',
      backupLabel: 'AWS 日本 10', backupAddress: '192.0.2.2:8002',
      primaryExitIp: '203.0.113.10',
    });
    await kernel.close(profile.id);
  });

  it('主备会话启动即同步 primary 初始状态，避免沿用上次会话的备用提示', async () => {
    const driver = makeDriver('proxy-initial').driver;
    const events: ProfileProxyStatus[] = [];
    const kernel = new BrowserKernel({
      drivers: [driver],
      resolveProxy: async () => ({ protocol: 'http', host: '127.0.0.1', port: 1 }),
      onProxyStatus: (status) => events.push(status),
    });
    const profile: BrowserProfile = {
      ...makeProfile('proxy-initial'), proxyId: 'primary', backupProxyId: 'backup',
      proxyFailover: { enabled: true },
    };
    await kernel.launch(profile, { profileId: profile.id });
    expect(events).toContainEqual(expect.objectContaining({ profileId: profile.id, active: 'primary' }));
    await kernel.close(profile.id);
  });

  it.each([true, false])(
    '主备链路均解析时提供独立锁定中继（自动切换：%s）',
    async (failoverEnabled) => {
      let captured: Parameters<KernelDriver['launch']>[0] | undefined;
      const state = makeDriver(`locked-relays-${failoverEnabled}`);
      const kernel = new BrowserKernel({
        drivers: [{
          name: 'capture-locked-relays',
          launch: async (spec) => {
            captured = spec;
            return state.driver.launch(spec);
          },
        }],
        resolveProxy: async (_profileId, proxyId) => ({
          protocol: 'http',
          host: '127.0.0.1',
          port: proxyId === 'primary' ? 8001 : 8002,
        }),
      });
      const profile = {
        ...makeProfile(`locked-relays-${failoverEnabled}`),
        proxyId: 'primary',
        backupProxyId: 'backup',
        proxyFailover: { enabled: failoverEnabled },
      };
      await kernel.launch(profile, { profileId: profile.id });
      const chain = captured?.proxy?.chainServers;
      expect(chain).toBeDefined();
      const primary = new URL(chain!.primary);
      const backup = new URL(chain!.backup);
      expect(primary.hostname).toBe('127.0.0.1');
      expect(backup.hostname).toBe('127.0.0.1');
      expect(Number(primary.port)).toBeGreaterThan(0);
      expect(Number(backup.port)).toBeGreaterThan(0);
      expect(primary.port).not.toBe(backup.port);
      await kernel.close(profile.id);
    },
  );

  it('只有主代理时不显示主备锁定入口', async () => {
    let captured: Parameters<KernelDriver['launch']>[0] | undefined;
    const state = makeDriver('no-backup-lock');
    const kernel = new BrowserKernel({
      drivers: [{
        name: 'capture-no-backup-lock',
        launch: async (spec) => {
          captured = spec;
          return state.driver.launch(spec);
        },
      }],
      resolveProxy: async () => ({ protocol: 'http', host: '127.0.0.1', port: 1 }),
    });
    const profile = { ...makeProfile('no-backup-lock'), proxyId: 'primary' };
    await kernel.launch(profile, { profileId: profile.id });
    expect(captured?.proxy?.chainServers).toBeUndefined();
    await kernel.close(profile.id);
  });

  it('内置本地备用由独立解析器提供，不查询代理凭据仓储', async () => {
    const driver = makeDriver('local-backup').driver;
    const credentialLookups: string[] = [];
    let localResolutions = 0;
    const kernel = new BrowserKernel({
      drivers: [driver],
      resolveProxy: async (_profileId, proxyId) => {
        credentialLookups.push(proxyId);
        return { protocol: 'http', host: '127.0.0.1', port: 1 };
      },
      resolveLocalBackup: () => {
        localResolutions += 1;
        return { protocol: 'http', host: '127.0.0.1', port: 2 };
      },
    });
    const profile: BrowserProfile = {
      ...makeProfile('local-backup'), proxyId: 'primary', backupProxyId: LOCAL_BACKUP_PROXY_ID,
      proxyFailover: { enabled: true },
    };
    await kernel.launch(profile, { profileId: profile.id });
    expect(credentialLookups).toEqual(['primary']);
    expect(localResolutions).toBe(1);
    expect(kernel.getProxyStatus(profile.id)).toMatchObject({
      active: 'primary', backupProxyId: LOCAL_BACKUP_PROXY_ID,
    });
    await kernel.close(profile.id);
  });

  it('内置本地备用可使用环境指定的独立前置', async () => {
    const driver = makeDriver('local-backup-upstream').driver;
    const credentialLookups: Array<{ proxyId: string; upstreamId?: string }> = [];
    let localResolutions = 0;
    const kernel = new BrowserKernel({
      drivers: [driver],
      resolveProxy: async (_profileId, proxyId, upstreamId) => {
        credentialLookups.push({ proxyId, ...(upstreamId ? { upstreamId } : {}) });
        return { protocol: 'http', host: '127.0.0.1', port: 1 };
      },
      resolveLocalBackup: () => {
        localResolutions += 1;
        return { protocol: 'http', host: '127.0.0.1', port: 2 };
      },
    });
    const profile: BrowserProfile = {
      ...makeProfile('local-backup-upstream'),
      proxyId: 'primary', proxyUpstreamId: 'primary-upstream',
      backupProxyId: LOCAL_BACKUP_PROXY_ID, backupProxyUpstreamId: 'backup-upstream',
      proxyFailover: { enabled: true },
    };
    await kernel.launch(profile, { profileId: profile.id });
    expect(credentialLookups).toEqual([
      { proxyId: 'primary', upstreamId: 'primary-upstream' },
      { proxyId: 'backup-upstream' },
    ]);
    expect(localResolutions).toBe(1);
    await kernel.close(profile.id);
  });

  it('直连主线路搭配本地备用时启动故障切换中继，且不查询主代理凭据', async () => {
    let captured: Parameters<KernelDriver['launch']>[0] | undefined;
    const state = makeDriver('direct-with-local-backup');
    const resolveProxy = vi.fn(async () => ({
      protocol: 'http' as const, host: '127.0.0.1', port: 1,
    }));
    const kernel = new BrowserKernel({
      drivers: [{
        name: 'capture-direct-route',
        launch: async (spec) => {
          captured = spec;
          return state.driver.launch(spec);
        },
      }],
      resolveProxy,
      resolveLocalBackup: () => ({ protocol: 'http', host: '127.0.0.1', port: 2 }),
    });
    const profile: BrowserProfile = {
      ...makeProfile('direct-with-local-backup'),
      backupProxyId: LOCAL_BACKUP_PROXY_ID,
      proxyFailover: { enabled: true },
    };

    await kernel.launch(profile, { profileId: profile.id });
    expect(resolveProxy).not.toHaveBeenCalled();
    expect(captured?.proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(captured?.routeDisplay).toMatchObject({
      hasProxy: true,
      primaryLabel: '宿主机直连',
      backupLabel: '本地代理',
    });
    expect(kernel.getProxyStatus(profile.id)).toMatchObject({
      active: 'primary', backupProxyId: LOCAL_BACKUP_PROXY_ID,
    });
    await kernel.close(profile.id);
  });

  it('浏览器自行退出会清理运行记录并上报诊断信息', async () => {
    const { driver, emitExit } = makeDriver();
    const exited: BrowserProcessExit[] = [];
    const kernel = new BrowserKernel({ drivers: [driver], onExit: (exit) => exited.push(exit) });
    const profile = makeProfile();
    const result = await kernel.launch(profile, { profileId: profile.id });
    expect(result.pid).toBe(321);
    expect(await kernel.listRunning()).toEqual([profile.id]);

    emitExit();
    expect(await kernel.listRunning()).toEqual([]);
    expect(exited).toEqual([{
      profileId: profile.id,
      pid: 321,
      startedAt: result.startedAt,
      kernelUsed: 'test-driver',
      reason: 'unexpected',
    }]);

    await kernel.close(profile.id);
    expect(exited).toHaveLength(1);
  });

  it('显式关闭幂等且不会误报异常退出', async () => {
    const state = makeDriver();
    const { driver, emitExit } = state;
    const exited: string[] = [];
    const kernel = new BrowserKernel({ drivers: [driver], onExit: (exit) => exited.push(exit.profileId) });
    const profile = makeProfile();
    await kernel.launch(profile, { profileId: profile.id });

    await kernel.close(profile.id);
    emitExit();
    await kernel.close(profile.id);
    expect(state.closeCalls).toBe(1);
    expect(exited).toEqual([]);
    expect(await kernel.listRunning()).toEqual([]);
  });

  it('退出前拒绝重复启动，退出后可立即重启', async () => {
    const first = makeDriver();
    const kernel = new BrowserKernel({ drivers: [first.driver] });
    const profile = makeProfile();
    await kernel.launch(profile, { profileId: profile.id });
    await expect(kernel.launch(profile, { profileId: profile.id })).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
    });

    first.emitExit();
    await expect(kernel.launch(profile, { profileId: profile.id })).resolves.toMatchObject({
      profileId: profile.id,
    });
    await kernel.close(profile.id);
  });

  it('已配置代理但无法解析时阻止直连启动', async () => {
    let launchCalls = 0;
    const driver: KernelDriver = {
      name: 'must-not-launch', launch: async ({ profile }) => {
        launchCalls += 1;
        return makeDriver(profile.id).driver.launch({ profile, options: { profileId: profile.id } });
      },
    };
    const profile = { ...makeProfile('proxy-required'), proxyId: 'missing' };
    const withoutResolver = new BrowserKernel({ drivers: [driver] });
    await expect(withoutResolver.launch(profile, { profileId: profile.id }))
      .rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE' });
    const missingProxy = new BrowserKernel({ drivers: [driver], resolveProxy: async () => undefined });
    await expect(missingProxy.launch(profile, { profileId: profile.id }))
      .rejects.toMatchObject({ code: 'E_PROXY_NOT_FOUND' });
    expect(launchCalls).toBe(0);
  });

  it('驱动启动失败不会残留运行记录', async () => {
    const driver: KernelDriver = {
      name: 'broken-driver',
      launch: async () => {
        throw new Error('launch failed');
      },
    };
    const kernel = new BrowserKernel({ drivers: [driver] });
    const profile = makeProfile();
    await expect(kernel.launch(profile, { profileId: profile.id })).rejects.toThrow(
      'launch failed',
    );
    expect(await kernel.listRunning()).toEqual([]);
  });

  it('驱动启动失败会释放主备外部节点租约', async () => {
    const released: string[] = [];
    const driver: KernelDriver = {
      name: 'broken-driver', launch: async () => { throw new Error('launch failed'); },
    };
    const kernel = new BrowserKernel({
      drivers: [driver],
      resolveProxy: async (_profileId, proxyId) => ({
        protocol: 'http', host: '127.0.0.1', port: 1,
        release: async () => { released.push(proxyId); },
      }),
    });
    const profile = {
      ...makeProfile('failed-lease'), proxyId: 'primary', backupProxyId: 'backup',
      proxyFailover: { enabled: true },
    };
    await expect(kernel.launch(profile, { profileId: profile.id })).rejects.toThrow('launch failed');
    expect(released).toEqual(['backup', 'primary']);
    expect(await kernel.listRunning()).toEqual([]);
  });

  it('显式关闭与自然退出均只释放一次外部节点租约', async () => {
    let releases = 0;
    const state = makeDriver('lease-close');
    const kernel = new BrowserKernel({
      drivers: [state.driver],
      resolveProxy: async () => ({
        protocol: 'http', host: '127.0.0.1', port: 1,
        release: async () => { releases += 1; },
      }),
    });
    const profile = { ...makeProfile('lease-close'), proxyId: 'primary' };
    await kernel.launch(profile, { profileId: profile.id });
    await kernel.close(profile.id);
    state.emitExit();
    await kernel.close(profile.id);
    expect(releases).toBe(1);

    const natural = makeDriver('lease-exit');
    const naturalKernel = new BrowserKernel({
      drivers: [natural.driver],
      resolveProxy: async () => ({
        protocol: 'http', host: '127.0.0.1', port: 1,
        release: async () => { releases += 1; },
      }),
    });
    const exiting = { ...makeProfile('lease-exit'), proxyId: 'primary' };
    await naturalKernel.launch(exiting, { profileId: exiting.id });
    natural.emitExit();
    await naturalKernel.close(exiting.id);
    await vi.waitFor(() => expect(releases).toBe(2));
  });

  it('启动中拒绝重复启动，停止会等待启动收口后关闭实例', async () => {
    const profile = makeProfile();
    let launchCalls = 0;
    let closeCalls = 0;
    let release!: (instance: RunningInstance) => void;
    const pending = new Promise<RunningInstance>((resolve) => {
      release = resolve;
    });
    const driver: KernelDriver = {
      name: 'delayed-driver',
      launch: async () => {
        launchCalls += 1;
        return pending;
      },
    };
    const kernel = new BrowserKernel({ drivers: [driver] });
    const launching = kernel.launch(profile, { profileId: profile.id });
    await expect(kernel.launch(profile, { profileId: profile.id })).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
    });
    expect(launchCalls).toBe(1);

    const closing = kernel.close(profile.id);
    release({
      profileId: profile.id,
      startedAt: new Date().toISOString(),
      onExit: () => undefined,
      close: async () => {
        closeCalls += 1;
      },
    });
    await launching;
    await closing;
    expect(closeCalls).toBe(1);
    expect(kernel.isActive(profile.id)).toBe(false);
  });

  it('旧内核明确拒绝逐 Tab 路由并保持既有全环境代理行为', async () => {
    const profile = makeProfile('legacy-tab-routing');
    const driver = makeDriver(profile.id).driver;
    const kernel = new BrowserKernel({ drivers: [driver] });
    await kernel.launch(profile, { profileId: profile.id });
    // SAFETY: 旧驱动在检查能力后就会抛错，不会读取 Page 的任何属性。
    const page = {} as Page;
    await expect(kernel.setTabProxyMode(profile.id, page, 'direct')).rejects.toMatchObject({
      code: 'E_KERNEL_CAPABILITY_UNSUPPORTED',
    });
    await expect(kernel.inspectTabNetworkRouting(profile.id, page)).rejects.toMatchObject({
      code: 'E_KERNEL_CAPABILITY_UNSUPPORTED',
    });
    await kernel.close(profile.id);
  });

  it('配置代理的环境拒绝显式直连，且不把请求送达内核', async () => {
    const profile = { ...makeProfile('proxy-no-direct'), proxyId: 'primary' };
    const state = makeDriver(profile.id);
    const setTabProxyMode = vi.fn();
    state.instance.setTabProxyMode = setTabProxyMode;
    const kernel = new BrowserKernel({
      drivers: [state.driver],
      resolveProxy: async () => ({ protocol: 'http', host: '127.0.0.1', port: 1 }),
    });
    await kernel.launch(profile, { profileId: profile.id });
    // SAFETY: 主进程在读取 Page 前就会拒绝 direct，不会访问这个测试替身。
    const page = {} as Page;
    await expect(kernel.setTabProxyMode(profile.id, page, 'direct')).rejects.toMatchObject({
      code: 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
    });
    expect(setTabProxyMode).not.toHaveBeenCalled();
    await kernel.close(profile.id);
  });

  it('closeAll 回收全部运行实例', async () => {
    const closed: string[] = [];
    const driver: KernelDriver = {
      name: 'multi-driver',
      launch: async ({ profile }) => ({
        profileId: profile.id,
        startedAt: new Date().toISOString(),
        onExit: () => undefined,
        close: async () => {
          closed.push(profile.id);
        },
      }),
    };
    const kernel = new BrowserKernel({ drivers: [driver] });
    const first = makeProfile('first');
    const second = makeProfile('second');
    await kernel.launch(first, { profileId: first.id });
    await kernel.launch(second, { profileId: second.id });

    await kernel.closeAll();
    expect(closed).toEqual([first.id, second.id]);
    expect(await kernel.listRunning()).toEqual([]);
  });

  it('传递下载目录，并转发浏览器下载页与 RPA artifact 模式', async () => {
    const profile = makeProfile('downloads');
    const state = makeDriver(profile.id);
    const openDownloadsPage = vi.fn().mockResolvedValue(undefined);
    const withArtifactDownloads = vi.fn(
      async <T>(operation: () => Promise<T>): Promise<T> => operation(),
    );
    state.instance.openDownloadsPage = openDownloadsPage;
    state.instance.withArtifactDownloads = withArtifactDownloads;
    let launchSpec: Parameters<KernelDriver['launch']>[0] | undefined;
    const kernel = new BrowserKernel({
      downloadsDir: '/tmp/shadowedge-downloads',
      drivers: [{
        name: 'download-driver',
        launch: async (spec) => {
          launchSpec = spec;
          return state.instance;
        },
      }],
    });

    await kernel.launch(profile, { profileId: profile.id });
    expect(launchSpec?.downloadsDir).toBe('/tmp/shadowedge-downloads');
    await kernel.openDownloadsPage(profile.id);
    expect(openDownloadsPage).toHaveBeenCalledOnce();
    await expect(kernel.withArtifactDownloads(profile.id, async () => 'artifact')).resolves.toBe('artifact');
    expect(withArtifactDownloads).toHaveBeenCalledOnce();
    await kernel.close(profile.id);
    await expect(kernel.openDownloadsPage(profile.id)).rejects.toMatchObject({
      code: 'E_PROFILE_NOT_RUNNING',
    });
  });
});
