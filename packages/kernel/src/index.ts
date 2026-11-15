import type { BrowserProfile, LaunchOptions, LaunchResult, ProfileProxyStatus, ProxyHealth, TabNetworkRouting, TabProxyMode, Uuid } from '@shadowedge/core';
import type { BrowserContext, Page } from 'patchright';
import { LOCAL_BACKUP_PROXY_ID, ShadowEdgeError } from '@shadowedge/core';
import { resolveLocalUpstream, startFailoverRelay, startRelay, type FailoverRelayHandle, type RelayHandle } from '@shadowedge/proxy';
import type {
  KernelDriver,
  ResolvedProxy,
  ResolvedUpstreamProxy,
  RunningInstance,
} from './driver.js';
import { ChromiumCdpDriver } from './drivers/chromium-cdp.js';
import { installProxyStatusBanner } from './proxy-status-banner.js';
import { installNetworkFailureFailover } from './network-failover.js';
import { runConnectionPreflight } from './connection-preflight.js';

export type {
  KernelDriver,
  KernelLaunchSpec,
  ResolvedProxy,
  ResolvedUpstreamProxy,
  RunningInstance,
} from './driver.js';
export { PatchrightDriver, buildLaunchConfig } from './drivers/patchright.js';
export {
  ChromiumCdpDriver,
  encodeFingerprintPortrait,
  createNativeTabNetworkRouter,
  resolveKernelExecutable,
} from './drivers/chromium-cdp.js';
export type { ChromiumCdpDriverOptions } from './drivers/chromium-cdp.js';

export interface BrowserKernelDeps {
  /** 按 proxyId 解析出可用代理（含已解封凭据）。由 handlers 层从加密仓储提供。 */
  resolveProxy?: (proxyId: Uuid) => Promise<ResolvedUpstreamProxy | undefined>;
  resolveProxyExit?: (proxyId: Uuid, forceRefresh?: boolean) => Promise<ProxyHealth | undefined>;
  /** 内置本地备用出口；测试可注入受控本机代理，生产默认自动发现。 */
  resolveLocalBackup?: () => ResolvedUpstreamProxy;
  onProxyStatus?: (status: ProfileProxyStatus) => void;
  /** 驱动注册表，默认自研 Chromium 优先；Camoufox 备驱动就绪后在此追加。 */
  drivers?: KernelDriver[];
  /** 用户手动关窗或浏览器异常退出；显式 kernel.close() 不触发此回调。 */
  onExit?: (profileId: Uuid) => void;
}

/**
 * 内核门面：驱动选择、并发守卫、会话跟踪。
 * 渲染层/调用方只与 BrowserKernel 交互，不感知具体驱动。
 */
export class BrowserKernel {
  private readonly drivers: KernelDriver[];
  private readonly resolveProxy?: (proxyId: Uuid) => Promise<ResolvedUpstreamProxy | undefined>;
  private readonly resolveProxyExit?: (proxyId: Uuid, forceRefresh?: boolean) => Promise<ProxyHealth | undefined>;
  private readonly resolveLocalBackup: () => ResolvedUpstreamProxy;
  private readonly onProxyStatusCallback?: (status: ProfileProxyStatus) => void;
  private readonly proxyStatusListeners = new Set<(status: ProfileProxyStatus) => void>();
  private readonly proxyStatuses = new Map<Uuid, ProfileProxyStatus>();
  private readonly failoverRelays = new Map<Uuid, FailoverRelayHandle>();
  private readonly onExit?: (profileId: Uuid) => void;
  private running = new Map<Uuid, RunningInstance>();
  private launching = new Map<Uuid, Promise<LaunchResult>>();

  constructor(deps: BrowserKernelDeps = {}) {
    this.drivers = deps.drivers ?? [new ChromiumCdpDriver()];
    this.resolveProxy = deps.resolveProxy;
    this.resolveProxyExit = deps.resolveProxyExit;
    this.resolveLocalBackup = deps.resolveLocalBackup ?? resolveLocalUpstream;
    this.onProxyStatusCallback = deps.onProxyStatus;
    this.onExit = deps.onExit;
  }

  async launch(profile: BrowserProfile, options: LaunchOptions): Promise<LaunchResult> {
    if (this.isActive(profile.id)) {
      throw new ShadowEdgeError('E_PROFILE_BUSY', `环境 ${profile.id} 已在运行`);
    }

    const pending = this.launchInternal(profile, options);
    this.launching.set(profile.id, pending);
    try {
      return await pending;
    } finally {
      if (this.launching.get(profile.id) === pending) this.launching.delete(profile.id);
    }
  }

  private async launchInternal(
    profile: BrowserProfile,
    options: LaunchOptions,
  ): Promise<LaunchResult> {
    // T8：Chromium 不支持 SOCKS5 认证与代理链，真实代理一律由本机中继承接，
    // Chromium 只看见 127.0.0.1 上的无认证 HTTP 代理。
    let relay: RelayHandle | undefined;
    let updateProxyStatus: ((status: ProfileProxyStatus) => Promise<void>) | undefined;
    let proxyStatusQueue = Promise.resolve();
    let closeNetworkFailover: (() => Promise<void>) | undefined;
    let failoverRelay: FailoverRelayHandle | undefined;
    let proxy: ResolvedProxy | undefined;
    let relayClosed = false;
    let backupExitRequested = false;
    let backupExitAttempts = 0;
    let backupExitRetryTimer: NodeJS.Timeout | undefined;
    const refreshBackupExit = (): void => {
      if (!this.resolveProxyExit || !profile.backupProxyId || !failoverRelay || backupExitRequested || relayClosed) return;
      backupExitRequested = true;
      backupExitAttempts += 1;
      failoverRelay.updateBackupExitStatus('checking');
      // 只有备用真正生效才强制实时探测；启动时的健康缓存不能冒充当前出口证据。
      void this.resolveProxyExit(profile.backupProxyId, true).then((health) => {
        if (relayClosed) return;
        if (!health?.exitIp) throw new Error('备用出口探测未返回 IP');
        failoverRelay?.updateBackupExit(health.exitIp, health.checkedAt);
      }).catch(() => {
        if (relayClosed) return;
        // 前三次快速重试，此后低频持续恢复；不能三次失败后永久停在“IP 确认中”。
        failoverRelay?.updateBackupExitStatus('retry-scheduled');
        const delayMs = backupExitAttempts < 3 ? 5000 : 60000;
        backupExitRetryTimer = setTimeout(() => {
          backupExitRequested = false;
          refreshBackupExit();
        }, delayMs);
        backupExitRetryTimer.unref();
      });
    };
    if (profile.proxyId) {
      if (!this.resolveProxy) {
        throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '环境已配置代理，但内核没有代理解析器，已阻止直连启动');
      }
      const upstream = await this.resolveProxy(profile.proxyId);
      if (!upstream) {
        throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '主代理无法解析，已阻止直连启动');
      }
      const { upstream: firstHop, fallbackUpstream, ...relayProxy } = upstream;
      const backup = profile.backupProxyId && profile.proxyFailover?.enabled !== false
        ? profile.backupProxyId === LOCAL_BACKUP_PROXY_ID
          ? this.resolveLocalBackup()
          : await this.resolveProxy(profile.backupProxyId)
        : undefined;
      if (profile.backupProxyId && profile.proxyFailover?.enabled !== false && !backup) {
        throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '备用代理无法解析，已阻止直连启动');
      }
      if (backup && profile.backupProxyId) {
        const { upstream: backupFirstHop, fallbackUpstream: backupFallbackUpstream, ...backupProxy } = backup;
        failoverRelay = await startFailoverRelay(relayProxy, {
          profileId: profile.id,
          primaryProxyId: profile.proxyId,
          backupProxyId: profile.backupProxyId,
          upstream: firstHop,
          fallbackUpstream,
          backup: { proxy: backupProxy, upstream: backupFirstHop, fallbackUpstream: backupFallbackUpstream },
          enabled: profile.proxyFailover?.enabled ?? true,
          onStatus: (status) => {
            this.proxyStatuses.set(profile.id, status);
            this.emitProxyStatus(status);
            void updateProxyStatus?.(status).catch(() => undefined);
            if (status.active === 'backup' || status.active === 'partial-backup') refreshBackupExit();
          },
        });
        relay = failoverRelay;
      } else {
        relay = await startRelay(relayProxy, { upstream: firstHop, fallbackUpstream });
      }
      proxy = { server: relay.server };
    }

    const closeRelay = async () => {
      if (!relay || relayClosed) return;
      relayClosed = true;
      if (backupExitRetryTimer) clearTimeout(backupExitRetryTimer);
      await relay.close();
    };

    // 在首个页面请求前验证内置安全目标，避免每次启动都让真实上传先失败一次。
    if (failoverRelay) await runConnectionPreflight(profile, failoverRelay);

    const driver = this.drivers[0]!;
    let instance: RunningInstance;
    try {
      instance = await driver.launch({ profile, options, proxy });
    } catch (error) {
      await closeRelay().catch(() => undefined);
      throw error;
    }

    const failoverStatus = failoverRelay?.getStatus();
    if (failoverStatus) {
      this.proxyStatuses.set(profile.id, failoverStatus);
      this.emitProxyStatus(failoverStatus);
    }
    if (instance.getContext && failoverStatus) {
      try {
        const context = instance.getContext;
        closeNetworkFailover = await installNetworkFailureFailover(
          context(),
          (target, generation) => failoverRelay?.reportPrimaryStreamFailure(target, generation),
          () => failoverRelay?.getDecisionGeneration() ?? 0,
        );
        let updateProxyBanner: ((status: ProfileProxyStatus) => Promise<void>) | undefined;
        let nativeAvailable = Boolean(instance.updateNativeProxyStatus);
        const paintProxyStatus = async (status: ProfileProxyStatus): Promise<void> => {
          if (nativeAvailable && instance.updateNativeProxyStatus) {
            try {
              if (await instance.updateNativeProxyStatus(status)) return;
            } catch {
              // 旧内核不支持自定义 Browser 域时，仅提示层回退，网络失败监听仍保持启用。
            }
            nativeAvailable = false;
          }
          updateProxyBanner ??= await installProxyStatusBanner(context());
          await updateProxyBanner(status);
        };
        updateProxyStatus = (status) => {
          const task = proxyStatusQueue.then(() => paintProxyStatus(status));
          proxyStatusQueue = task.catch(() => undefined);
          return task;
        };
        await updateProxyStatus(failoverStatus);
      } catch (error) {
        await instance.close().catch(() => undefined);
        await closeRelay().catch(() => undefined);
        throw error;
      }
    }

    const innerClose = instance.close;
    instance.close = async () => {
      try {
        await closeNetworkFailover?.();
        await proxyStatusQueue;
        await innerClose();
      } finally {
        await closeRelay();
      }
    };

    this.running.set(profile.id, instance);
    if (failoverRelay) this.failoverRelays.set(profile.id, failoverRelay);
    instance.onExit(() => {
      // close() 会先删除运行记录，因此显式关闭不会重复上报 profile:exit。
      if (this.running.get(profile.id) !== instance) return;
      this.running.delete(profile.id);
      this.proxyStatuses.delete(profile.id);
      this.failoverRelays.delete(profile.id);
      void closeNetworkFailover?.().catch(() => undefined);
      void closeRelay().catch(() => undefined);
      this.onExit?.(profile.id);
    });

    return {
      profileId: profile.id,
      sessionId: crypto.randomUUID() as Uuid,
      pid: instance.pid,
      wsEndpoint: instance.wsEndpoint,
      startedAt: instance.startedAt,
      kernelUsed: instance.kernelUsed ?? driver.name,
    };
  }

  async close(
    profileId: Uuid,
    options: { beforeClose?: (context: BrowserContext) => Promise<void> } = {},
  ): Promise<void> {
    const pending = this.launching.get(profileId);
    if (pending) {
      try {
        await pending;
      } catch {
        return;
      }
    }
    const instance = this.running.get(profileId);
    if (!instance) return;
    let captureError: unknown;
    if (options.beforeClose && instance.getContext) {
      try {
        await options.beforeClose(instance.getContext());
      } catch (error) {
        captureError = error;
      }
    }
    this.running.delete(profileId);
    this.proxyStatuses.delete(profileId);
    this.failoverRelays.delete(profileId);
    await instance.close();
    // 中继由实例的 close 包装统一回收；天然退出则在 onExit 中回收。
    if (captureError) throw captureError;
  }

  supportsAutomationContext(profileId: Uuid): boolean {
    return Boolean(this.running.get(profileId)?.getContext);
  }


  /** 主进程恢复探测只订阅状态，不参与路由决策，当前会话仍由 FailoverRelay 固定。 */
  subscribeProxyStatus(listener: (status: ProfileProxyStatus) => void): () => void {
    this.proxyStatusListeners.add(listener);
    return () => this.proxyStatusListeners.delete(listener);
  }

  private emitProxyStatus(status: ProfileProxyStatus): void {
    this.onProxyStatusCallback?.(status);
    for (const listener of this.proxyStatusListeners) listener(status);
  }

  getProxyStatus(profileId: Uuid): ProfileProxyStatus | undefined {
    return this.proxyStatuses.get(profileId);
  }

  /** 仅执行路由切换；主链路实时健康检查由调用方在同一用户操作中完成。 */
  restorePrimaryProxy(profileId: Uuid): ProfileProxyStatus {
    if (!this.running.has(profileId)) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    const relay = this.failoverRelays.get(profileId);
    if (!relay) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '当前环境没有可切回的主备代理会话');
    }
    const restored = relay.restorePrimary();
    this.proxyStatuses.set(profileId, restored);
    return restored;
  }

  /** 原生 InfoBar 的进程内诊断；旧内核或 Shadow DOM 回退返回 undefined。 */
  async inspectNativeProxyStatus(
    profileId: Uuid,
  ): Promise<{ visibleCount: number; message: string } | undefined> {
    return this.running.get(profileId)?.inspectNativeProxyStatus?.();
  }

  async setTabProxyMode(
    profileId: Uuid,
    page: Page,
    mode: TabProxyMode,
  ): Promise<TabNetworkRouting> {
    const instance = this.running.get(profileId);
    if (!instance) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    if (!instance.setTabProxyMode) {
      throw new ShadowEdgeError(
        'E_KERNEL_CAPABILITY_UNSUPPORTED',
        '当前内核不支持逐 Tab 网络路由；原全环境代理策略保持不变',
      );
    }
    return instance.setTabProxyMode(page, mode);
  }

  async inspectTabNetworkRouting(
    profileId: Uuid,
    page: Page,
  ): Promise<TabNetworkRouting> {
    const instance = this.running.get(profileId);
    if (!instance) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    if (!instance.inspectTabNetworkRouting) {
      throw new ShadowEdgeError(
        'E_KERNEL_CAPABILITY_UNSUPPORTED',
        '当前内核不支持逐 Tab 网络路由；原全环境代理策略保持不变',
      );
    }
    return instance.inspectTabNetworkRouting(page);
  }

  getAutomationContext(profileId: Uuid): BrowserContext {
    const instance = this.running.get(profileId);
    if (!instance) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    if (!instance.getContext) {
      throw new ShadowEdgeError('E_INTERNAL', `环境 ${profileId} 的驱动不支持自动化上下文`);
    }
    return instance.getContext();
  }

  async listRunning(): Promise<Uuid[]> {
    return Array.from(this.running.keys());
  }

  async listActive(): Promise<Uuid[]> {
    return [...new Set([...this.launching.keys(), ...this.running.keys()])];
  }

  isActive(profileId: Uuid): boolean {
    return this.running.has(profileId) || this.launching.has(profileId);
  }

  /** 应用退出时等待启动收口，并逐项回收浏览器与代理中继。 */
  async closeAll(): Promise<void> {
    const profileIds = new Set([...this.launching.keys(), ...this.running.keys()]);
    const failures: unknown[] = [];
    for (const profileId of profileIds) {
      try {
        await this.close(profileId);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new ShadowEdgeError('E_INTERNAL', `${failures.length} 个环境退出时关闭失败`, {
        details: { count: failures.length },
        cause: failures[0],
      });
    }
  }
}
export { createKernelLaunchAuthorization, KERNEL_LAUNCH_KEK_ENV } from './launch-token.js';
export type { KernelLaunchAuthorization } from './launch-token.js';
