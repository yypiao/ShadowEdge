import { execFile } from 'node:child_process';
import type { BrowserProcessExit, BrowserProfile, LaunchOptions, LaunchResult, ProfileProxyStatus, ProxyHealth, ProxyResourceRoute, ProxyTunnelTarget, TabNetworkRouting, TabProxyMode, Uuid } from '@shadowedge/core';
import type { BrowserContext, Page } from 'patchright';
import {
  compatUpstreamSelection,
  getBackupUpstreamIds,
  getProfileUpstreamIds,
  isTabProxyModeAllowed,
  LOCAL_BACKUP_PROXY_ID,
  ShadowEdgeError,
} from '@shadowedge/core';
import {
  resolveLocalUpstream,
  startFailoverRelay,
  startRelay,
  type FailoverRelayHandle,
  type RelayHandle,
  type RelayProxy,
} from '@shadowedge/proxy';
import type {
  KernelDriver,
  NativeProxyRouteDisplay,
  ResolvedProxy,
  ResolvedUpstreamProxy,
  RunningInstance,
} from './driver.js';
import { ChromiumCdpDriver } from './drivers/chromium-cdp.js';
import { installProxyStatusTitle } from './proxy-status-banner.js';
import { installNetworkFailureFailover } from './network-failover.js';
import { runConnectionPreflight } from './connection-preflight.js';

export type {
  KernelDriver,
  KernelLaunchSpec,
  NativeProxyRouteDisplay,
  ResolvedProxy,
  ResolvedUpstreamProxy,
  RunningInstance,
} from './driver.js';
export { PatchrightDriver, buildLaunchConfig, clearCrashExitMarker } from './drivers/patchright.js';
export { applyMacDockProfileAppearance, applyMacDockProfileName } from './mac-dock-tile.js';
export {
  ChromiumCdpDriver,
  encodeFingerprintPortrait,
  replaceWindowNameWithProxyLabel,
  createNativeTabNetworkRouter,
  proxyChainLaunchArgs,
  resolveKernelExecutable,
} from './drivers/chromium-cdp.js';
export type { ChromiumCdpDriverOptions } from './drivers/chromium-cdp.js';

export interface BrowserKernelDeps {
  /** 用户可见下载目录；由桌面端显式传入系统 Downloads/JueJie。 */
  downloadsDir?: string;
  /** 按 proxyId 解析出可用代理（含已解封凭据）。由 handlers 层从加密仓储提供。 */
  resolveProxy?: (profileId: Uuid, proxyId: Uuid, upstreamSelection?: Uuid | Uuid[]) => Promise<ResolvedUpstreamProxy | undefined>;
  resolveProxyExit?: (proxyId: Uuid, forceRefresh?: boolean, upstreamSelection?: Uuid | Uuid[]) => Promise<ProxyHealth | undefined>;
  resolveProxyResourceRoutes?: (profileId: Uuid) => ProxyResourceRoute[];
  onProxyResourceRouteLearned?: (route: ProxyResourceRoute) => void;
  /** 内置本地备用出口；测试可注入受控本机代理，生产默认自动发现。 */
  resolveLocalBackup?: () => ResolvedUpstreamProxy;
  onProxyStatus?: (status: ProfileProxyStatus) => void;
  /** 驱动注册表，默认自研 Chromium 优先；Camoufox 备驱动就绪后在此追加。 */
  drivers?: KernelDriver[];
  /** 用户手动关窗或浏览器异常退出；显式 kernel.close() 不触发此回调。 */
  onExit?: (exit: BrowserProcessExit) => void;
}

/**
 * 内核门面：驱动选择、并发守卫、会话跟踪。
 * 渲染层/调用方只与 BrowserKernel 交互，不感知具体驱动。
 */
export class BrowserKernel {
  private readonly drivers: KernelDriver[];
  private readonly resolveProxy?: (profileId: Uuid, proxyId: Uuid, upstreamSelection?: Uuid | Uuid[]) => Promise<ResolvedUpstreamProxy | undefined>;
  private readonly resolveProxyExit?: (proxyId: Uuid, forceRefresh?: boolean, upstreamSelection?: Uuid | Uuid[]) => Promise<ProxyHealth | undefined>;
  private readonly resolveProxyResourceRoutes?: (profileId: Uuid) => ProxyResourceRoute[];
  private readonly onProxyResourceRouteLearned?: (route: ProxyResourceRoute) => void;
  private readonly resolveLocalBackup: () => ResolvedUpstreamProxy;
  private readonly onProxyStatusCallback?: (status: ProfileProxyStatus) => void;
  private readonly proxyStatusListeners = new Set<(status: ProfileProxyStatus) => void>();
  private readonly proxyStatuses = new Map<Uuid, ProfileProxyStatus>();
  private readonly failoverRelays = new Map<Uuid, FailoverRelayHandle>();
  private readonly onExit?: (exit: BrowserProcessExit) => void;
  private readonly downloadsDir?: string;
  private running = new Map<Uuid, RunningInstance>();
  private launching = new Map<Uuid, Promise<LaunchResult>>();
  /** 与 running 同生命周期；代理环境的 direct 请求必须在主进程先拒绝。 */
  private readonly proxyRequired = new Set<Uuid>();

  constructor(deps: BrowserKernelDeps = {}) {
    this.drivers = deps.drivers ?? [new ChromiumCdpDriver()];
    this.resolveProxy = deps.resolveProxy;
    this.resolveProxyExit = deps.resolveProxyExit;
    this.resolveProxyResourceRoutes = deps.resolveProxyResourceRoutes;
    this.onProxyResourceRouteLearned = deps.onProxyResourceRouteLearned;
    this.resolveLocalBackup = deps.resolveLocalBackup ?? resolveLocalUpstream;
    this.onProxyStatusCallback = deps.onProxyStatus;
    this.onExit = deps.onExit;
    this.downloadsDir = deps.downloadsDir;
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
    const lockedChainRelays: RelayHandle[] = [];
    let updateProxyStatus: ((status: ProfileProxyStatus) => Promise<void>) | undefined;
    let proxyStatusQueue = Promise.resolve();
    let closeNetworkFailover: (() => Promise<void>) | undefined;
    let failoverRelay: FailoverRelayHandle | undefined;
    let proxy: ResolvedProxy | undefined;
    const primaryProxyId = profile.proxyId;
    const backupConfigured = Boolean(profile.backupProxyId);
    const backupEnabled = backupConfigured && profile.proxyFailover?.enabled !== false;
    const routeDisplay: NativeProxyRouteDisplay = {
      // 直连主线路 + 备用也需要本地中继，浏览器才能在连接失败后切换到备用。
      hasProxy: Boolean(primaryProxyId || backupConfigured),
      primaryExitIp: options.primaryExitIp,
    };
    let relayClosed = false;
    const releases: Array<() => Promise<void>> = [];
    const resolveUpstream = async (proxyId: Uuid, upstreamIds: Uuid[] = []): Promise<ResolvedUpstreamProxy | undefined> => {
      const resolved = await this.resolveProxy?.(
        profile.id, proxyId, compatUpstreamSelection(upstreamIds),
      );
      if (resolved?.release) releases.push(resolved.release);
      return resolved;
    };
    const closeResources = async (): Promise<void> => {
      if (relayClosed) return;
      relayClosed = true;
      if (backupExitRetryTimer) clearTimeout(backupExitRetryTimer);
      let firstError: unknown;
      if (relay) {
        try { await relay.close(); } catch (error) { firstError = error; }
      }
      for (const lockedRelay of lockedChainRelays) {
        try { await lockedRelay.close(); } catch (error) { firstError ??= error; }
      }
      for (const release of releases.reverse()) {
        try { await release(); } catch (error) { firstError ??= error; }
      }
      if (firstError) throw firstError;
    };
    let backupExitRequested = false;
    let backupExitAttempts = 0;
    let backupExitRetryTimer: NodeJS.Timeout | undefined;
    const refreshBackupExit = (): void => {
      if (!this.resolveProxyExit || !profile.backupProxyId || !failoverRelay || backupExitRequested || relayClosed) return;
      backupExitRequested = true;
      backupExitAttempts += 1;
      failoverRelay.updateBackupExitStatus('checking');
      // 只有备用真正生效才强制实时探测；启动时的健康缓存不能冒充当前出口证据。
      void this.resolveProxyExit(
        profile.backupProxyId, true, compatUpstreamSelection(getBackupUpstreamIds(profile)),
      ).then((health) => {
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
    try {
      if (primaryProxyId || backupConfigured) {
        let relayProxy: RelayProxy | undefined;
        const primaryUpstreamIds = getProfileUpstreamIds(profile);
        const backupUpstreamIds = getBackupUpstreamIds(profile);
        let firstHops: ResolvedUpstreamProxy['upstreams'];
        let fallbackUpstream: ResolvedUpstreamProxy['fallbackUpstream'];
        if (primaryProxyId) {
          if (!this.resolveProxy) {
            throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '环境已配置代理，但内核没有代理解析器，已阻止直连启动');
          }
          const upstream = await resolveUpstream(primaryProxyId, primaryUpstreamIds);
          if (!upstream) {
            throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '主代理无法解析，已阻止直连启动');
          }
          routeDisplay.primaryLabel = upstream.label;
          routeDisplay.primaryAddress = `${upstream.host}:${upstream.port}`;
          const {
            upstream: legacyFirstHop, upstreams, fallbackUpstream: resolvedFallback,
            release: _primaryRelease, label: _primaryLabel, ...endpoint
          } = upstream;
          relayProxy = endpoint;
          firstHops = upstreams ?? (legacyFirstHop ? [legacyFirstHop] : undefined);
          fallbackUpstream = resolvedFallback;
        } else {
          routeDisplay.primaryLabel = '宿主机直连';
        }
        const backup = backupConfigured && profile.backupProxyId
          ? profile.backupProxyId === LOCAL_BACKUP_PROXY_ID
            ? await (async (): Promise<ResolvedUpstreamProxy> => {
              const local = this.resolveLocalBackup();
              if (backupUpstreamIds.length === 0) return local;
              const hops: NonNullable<ResolvedUpstreamProxy['upstreams']> = [];
              for (const upstreamId of backupUpstreamIds) {
                const resolvedHop = await resolveUpstream(upstreamId);
                if (!resolvedHop) throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '备用前置代理无法解析');
                const {
                  upstream: _ignoredLegacy, upstreams: _ignored, fallbackUpstream: _ignoredFallback,
                  release: _release, label: _hopLabel, ...hop
                } = resolvedHop;
                hops.push(hop);
              }
              return { ...local, upstreams: hops, fallbackUpstream: undefined };
            })()
            : await resolveUpstream(profile.backupProxyId, backupUpstreamIds)
          : undefined;
        if (backupConfigured && !backup) {
          throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '备用代理无法解析，已阻止直连启动');
        }
        let backupRoute: {
          proxy: RelayProxy;
          upstreams?: ResolvedUpstreamProxy['upstreams'];
          fallbackUpstream?: ResolvedUpstreamProxy['fallbackUpstream'];
        } | undefined;
        if (backup && profile.backupProxyId) {
          routeDisplay.backupLabel = profile.backupProxyId === LOCAL_BACKUP_PROXY_ID
            ? '本地代理'
            : backup.label;
          routeDisplay.backupAddress = `${backup.host}:${backup.port}`;
          const {
            upstream: legacyBackupHop, upstreams, fallbackUpstream: backupFallbackUpstream,
            release: _backupRelease, label: _backupLabel, ...backupProxy
          } = backup;
          backupRoute = {
            proxy: backupProxy,
            upstreams: upstreams ?? (legacyBackupHop ? [legacyBackupHop] : undefined),
            fallbackUpstream: backupFallbackUpstream,
          };
        }
        if (backupEnabled && backupRoute && profile.backupProxyId) {
          failoverRelay = await startFailoverRelay(relayProxy, {
            profileId: profile.id,
            primaryProxyId,
            backupProxyId: profile.backupProxyId,
            upstreams: firstHops,
            fallbackUpstream,
            backup: backupRoute,
            enabled: profile.proxyFailover?.enabled ?? true,
            resourceRoutes: this.resolveProxyResourceRoutes?.(profile.id) ?? [],
            // 只有具备完整链路实时检查时才允许把多主机失败合并为全局备用。
            globalFailover: this.resolveProxyExit !== undefined,
            checkPrimary: primaryProxyId && this.resolveProxyExit ? async () => {
              const health = await this.resolveProxyExit?.(
                primaryProxyId, true, compatUpstreamSelection(primaryUpstreamIds),
              );
              return health?.reachable === true;
            } : undefined,
            onResourceRouteLearned: (route) => this.onProxyResourceRouteLearned?.(route),
            onStatus: (status) => {
              this.proxyStatuses.set(profile.id, status);
              this.emitProxyStatus(status);
              void updateProxyStatus?.(status).catch(() => undefined);
              if (status.active === 'backup' || status.active === 'partial-backup') refreshBackupExit();
            },
          });
          relay = failoverRelay;
        } else if (relayProxy) {
          relay = await startRelay(relayProxy, { upstreams: firstHops, fallbackUpstream });
        }
        if (relay) proxy = { server: relay.server };

        // 锁定入口不参与自动熔断/恢复；链路失败直接报错，不能换路或回退直连。
        if (relayProxy && backupRoute && proxy) {
          const primaryLocked = await startRelay(relayProxy, {
            upstreams: firstHops,
            fallbackUpstream,
            timeoutMs: 10000,
          });
          lockedChainRelays.push(primaryLocked);
          const backupLocked = await startRelay(backupRoute.proxy, {
            upstreams: backupRoute.upstreams,
            fallbackUpstream: backupRoute.fallbackUpstream,
            timeoutMs: 10000,
          });
          lockedChainRelays.push(backupLocked);
          proxy.chainServers = {
            primary: primaryLocked.server,
            backup: backupLocked.server,
          };
        }
      }

      // 在首个页面请求前验证内置安全目标，避免每次启动都让真实上传先失败一次。
      if (failoverRelay) await runConnectionPreflight(profile, failoverRelay);
    } catch (error) {
      await closeResources().catch(() => undefined);
      throw error;
    }

    const driver = this.drivers[0]!;
    let instance: RunningInstance;
    this.proxyRequired.delete(profile.id);
    try {
      instance = await driver.launch({
        profile, options, proxy, routeDisplay, downloadsDir: this.downloadsDir,
      });
    } catch (error) {
      await closeResources().catch(() => undefined);
      throw error;
    }
    if (profile.proxyId) this.proxyRequired.add(profile.id);

    const failoverStatus = failoverRelay?.getStatus();
    if (failoverStatus) {
      this.proxyStatuses.set(profile.id, failoverStatus);
      this.emitProxyStatus(failoverStatus);
    }
    if (instance.getContext && (failoverStatus || instance.updateNativeProxyStatus)) {
      try {
        const context = instance.getContext;
        if (failoverStatus) {
          closeNetworkFailover = await installNetworkFailureFailover(
            context(),
            (target, generation) => failoverRelay?.reportPrimaryStreamFailure(target, generation),
            () => failoverRelay?.getDecisionGeneration() ?? 0,
            async (page) => {
              const inspect = instance.inspectTabNetworkRouting;
              if (!inspect) return true;
              try {
                const routing = await inspect(page);
                return routing.mode !== 'primary' && routing.mode !== 'backup';
              } catch (error) {
                // 旧内核没有查询接口时保留原有自动故障切换；查询失败时不猜测锁定状态。
                return error instanceof ShadowEdgeError
                  && error.code === 'E_KERNEL_CAPABILITY_UNSUPPORTED';
              }
            },
          );
        }
        let nativeStatusAvailable = Boolean(instance.updateNativeProxyStatus);
        let updateProxyTitle: ((status: ProfileProxyStatus) => Promise<void>) | undefined;
        const paintProxyStatus = async (status: ProfileProxyStatus): Promise<void> => {
          if (nativeStatusAvailable && instance.updateNativeProxyStatus) {
            try {
              await instance.updateNativeProxyStatus(status);
              return;
            } catch {
              // 旧内核没有原生状态接口时保留标题提示，不能因展示能力缺失阻断环境启动。
              nativeStatusAvailable = false;
            }
          }
          if (!failoverStatus) return;
          updateProxyTitle ??= await installProxyStatusTitle(context());
          await updateProxyTitle(status);
        };
        updateProxyStatus = (status) => {
          const task = proxyStatusQueue.then(() => paintProxyStatus(status));
          proxyStatusQueue = task.catch(() => undefined);
          return task;
        };
        await updateProxyStatus(failoverStatus ?? {
          profileId: profile.id,
          active: 'primary',
          primaryProxyId: profile.proxyId,
          backupProxyId: profile.backupProxyId,
          switchedHostCount: 0,
          routes: [],
        });
      } catch (error) {
        this.proxyRequired.delete(profile.id);
        await instance.close().catch(() => undefined);
        await closeResources().catch(() => undefined);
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
        await closeResources();
      }
    };

    this.running.set(profile.id, instance);
    if (failoverRelay) this.failoverRelays.set(profile.id, failoverRelay);
    instance.onExit(() => {
      // close() 会先删除运行记录，因此显式关闭不会重复上报 profile:exit。
      if (this.running.get(profile.id) !== instance) return;
      this.running.delete(profile.id);
      this.proxyRequired.delete(profile.id);
      this.proxyStatuses.delete(profile.id);
      this.failoverRelays.delete(profile.id);
      void closeNetworkFailover?.().catch(() => undefined);
      void closeResources().catch(() => undefined);
      this.onExit?.({
        profileId: profile.id,
        pid: instance.pid,
        startedAt: instance.startedAt,
        kernelUsed: instance.kernelUsed ?? driver.name,
        reason: 'unexpected',
      });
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
    this.proxyRequired.delete(profileId);
    this.proxyStatuses.delete(profileId);
    this.failoverRelays.delete(profileId);
    await instance.close();
    // 中继与外部节点租约由实例 close 统一回收；自然退出在 onExit 中回收。
    if (captureError) throw captureError;
  }

  supportsAutomationContext(profileId: Uuid): boolean {
    return Boolean(this.running.get(profileId)?.getContext);
  }


  /** 主进程可订阅实时状态；临时路由的自动恢复由 FailoverRelay 自己完成。 */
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

  upsertProxyResourceRoute(route: ProxyResourceRoute): void {
    const relay = this.failoverRelays.get(route.profileId);
    if (!relay) return;
    relay.upsertResourceRoute(route);
    this.proxyStatuses.set(route.profileId, relay.getStatus());
  }

  removeProxyResourceRoute(profileId: Uuid, target: ProxyTunnelTarget): void {
    const relay = this.failoverRelays.get(profileId);
    if (!relay) return;
    relay.removeResourceRoute(target);
    this.proxyStatuses.set(profileId, relay.getStatus());
  }

  /** 原生提示接口的进程内诊断；产品提示已统一由标签页标题承载。 */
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
    if (!isTabProxyModeAllowed(mode, this.proxyRequired.has(profileId))) {
      throw new ShadowEdgeError(
        'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
        '该环境已配置代理，所有公网网站必须使用代理，不能切换到本地直连',
        { details: { profileId } },
      );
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

  async focus(profileId: Uuid): Promise<void> {
    const instance = this.running.get(profileId);
    if (!instance) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    const pages = instance.getContext?.().pages() ?? [];
    const targetPage = pages.find((p) => !p.isClosed()) ?? pages[0];
    if (targetPage) {
      await targetPage.bringToFront().catch(() => undefined);
    }
    const pid = instance.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;

    // 仅靠 CDP Page.bringToFront 在 macOS/Windows 上无法跨应用将独立隔离内核窗口提到前台，需由系统级窗口激活补齐。
    if (process.platform === 'darwin') {
      await new Promise<void>((resolveDone) => {
        execFile(
          '/usr/bin/osascript',
          [
            '-e',
            `tell application "System Events" to set frontmost of first process whose unix id is ${pid} to true`,
          ],
          { timeout: 3_000 },
          () => resolveDone(),
        );
      });
    } else if (process.platform === 'win32') {
      await new Promise<void>((resolveDone) => {
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(New-Object -ComObject WScript.Shell).AppActivate(${pid}) | Out-Null`,
          ],
          { timeout: 3_000 },
          () => resolveDone(),
        );
      });
    }
  }

  async openDownloadsPage(profileId: Uuid): Promise<void> {
    const instance = this.running.get(profileId);
    if (!instance) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    if (!instance.openDownloadsPage) {
      throw new ShadowEdgeError('E_KERNEL_CAPABILITY_UNSUPPORTED', '当前内核不支持直接打开下载页');
    }
    await instance.openDownloadsPage();
  }

  async openNotificationSettings(profileId: Uuid): Promise<void> {
    const context = this.getAutomationContext(profileId);
    const page = await context.newPage();
    try {
      await page.goto('chrome://settings/content/notifications');
      await page.bringToFront();
    } catch (error) {
      await page.close().catch(() => undefined);
      throw new ShadowEdgeError('E_INTERNAL', '无法打开网站通知设置，请重试', {
        retryable: true,
        cause: error,
      });
    }
  }

  async withArtifactDownloads<T>(
    profileId: Uuid,
    operation: () => Promise<T>,
  ): Promise<T> {
    const instance = this.running.get(profileId);
    if (!instance) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', `环境 ${profileId} 未在运行`);
    }
    return instance.withArtifactDownloads
      ? instance.withArtifactDownloads(operation)
      : operation();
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
