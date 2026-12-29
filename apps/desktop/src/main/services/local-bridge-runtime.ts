import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import {
  LOCAL_BACKUP_PROXY_ID,
  LOCAL_BRIDGE_CHANNELS,
  STARTUP_IP_CHECK_URL,
  SYSTEM_UPSTREAM_PROXY_ID,
  ShadowEdgeError,
  normalizeUpstreamIds,
  toErrorPayload,
  toRuntimeBrowserProfile,
  type AccountAutofillResult,
  type ActiveProfileRuntimeView,
  type BrowserStorageState,
  type CloudLaunchBundle,
  type CloudProfile,
  type CloudProfileHealthCheckBundle,
  type CloudProfileStateMeta,
  type CloudProxy,
  type LaunchTicketResult,
  type LeaseHeartbeatResult,
  type LocalBridgeApi,
  type LocalBridgeChannel,
  type LocalBridgeEventName,
  type LocalBridgeEvents,
  type LocalBridgeShellKind,
  type LocalMigrationResult,
  type LocalMigrationSummary,
  type Logger,
  type Platform,
  type ProfileClearSiteDataInput,
  type ProfileClearSiteDataResult,
  type ProfileOpenUrlInput,
  type ProfileOpenUrlResult,
  type ProxyCredential,
  type ProxyHealth,
  type ResolvedLaunchProxy,
  type SyncAuthSessionInput,
  type Uuid,
} from '@shadowedge/core';
import {
  checkProxyHealth,
  detectSystemProxy,
  resolveLocalUpstream,
  type MihomoRouteManager,
  type UpstreamHop,
} from '@shadowedge/proxy';
import type { BrowserKernel, ResolvedUpstreamProxy } from '@shadowedge/kernel';
import type { Handlers } from '../handlers.js';
import type { ShadowEdgeDb } from './db.js';
import type { ProfileRepository } from './profile-repository.js';
import type { GroupRepository } from './group-repository.js';
import type { ProxyRepository } from './proxy-repository.js';
import type { AccountRepository } from './account-repository.js';
import type { StorageStateRepository } from './storage-state-repository.js';
import type { KernelRuntimeService } from './kernel-runtime.js';
import { runLaunchGate } from './launch-gate.js';
import { runProfileHealthCheck } from './profile-health-check.js';
import {
  autofillContextCredentials,
  clearContextSiteData,
  isOriginAllowedForCredential,
  openProfileUrl,
  pruneStorageStateForSite,
  type AutofillSiteOptions,
} from './site-session-helper.js';
import {
  captureStorageState,
  countOpfsFiles,
  openStartupPages,
  resolveStartupUrls,
  restoreOrCheckpointState,
  restoreSessionStorage,
} from './profile-state.js';

export type BridgeFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface LocalBridgeRuntimeDeps {
  appVersion: string;
  shellKind?: LocalBridgeShellKind;
  deviceId: Uuid;
  dataDir: string;
  logger: Logger;
  fetchImpl: BridgeFetch;
  kernel: BrowserKernel;
  kernelRuntime: KernelRuntimeService;
  getKernelVersion?: () => string | undefined;
  handlers: Handlers;
  db: ShadowEdgeDb;
  profileRepo: ProfileRepository;
  groupRepo: GroupRepository;
  proxyRepo: ProxyRepository;
  accountRepo: AccountRepository;
  storageStateRepo: StorageStateRepository;
  mihomoRoutes?: Pick<MihomoRouteManager, 'acquire' | 'acquireNodeConfig' | 'exportNodeConfig' | 'listNodes'>;
  emitBridgeEvent: <E extends LocalBridgeEventName>(
    event: E,
    payload: LocalBridgeEvents[E],
  ) => void;
  focusProfileWindow?: (profileId: Uuid) => void;
}

interface ActiveCloudSession {
  profileId: Uuid;
  ownerId: Uuid;
  leaseToken: string;
  leaseExpiresAt: string;
  startedAt: string;
  exitIp?: string;
  configOutdated?: boolean;
  heartbeatTimer?: NodeJS.Timeout;
}

interface CloudAuthBinding {
  apiBaseUrl: string;
  accessToken: string;
  refreshToken: string;
  ownerType: 'personal' | 'organization';
  ownerId: Uuid;
  userId: Uuid;
}

export type LocalBridgeHandlers = {
  [C in LocalBridgeChannel]: (
    payload: Parameters<LocalBridgeApi[C]>[0],
  ) => Promise<Awaited<ReturnType<LocalBridgeApi[C]>>> | Awaited<ReturnType<LocalBridgeApi[C]>>;
};

function currentPlatform(): Platform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

export class LocalBridgeRuntime {
  private authBinding: CloudAuthBinding | undefined;
  private refreshAuthInFlight: Promise<boolean> | undefined;
  private readonly activeSessions = new Map<Uuid, ActiveCloudSession>();
  /** 仅保存当前活跃/启动中云端实例的临时代理解密缓存，实例关闭立即清除。 */
  private readonly bundleProxies = new Map<Uuid, Record<Uuid, ResolvedLaunchProxy>>();
  /** 活跃云端实例持有的 Mihomo 路由租约释放回调。 */
  private readonly bundleRouteReleases = new Map<Uuid, Array<() => Promise<void>>>();
  /** 同一环境并发调用 ensureProfileLaunched 时复用同一次拉起，避免重复抢锁或提前返回。 */
  private readonly pendingEnsureLaunch = new Map<
    Uuid,
    Promise<{ profileId: Uuid; alreadyRunning: boolean; source: 'cloud' | 'local' }>
  >();

  constructor(private readonly deps: LocalBridgeRuntimeDeps) {}

  /** 供主进程内核 resolveProxy 钩子查询云端启动包中的临时解密代理（含多跳前置与内置本地代理）。 */
  resolveBundleProxy(
    profileId: Uuid,
    proxyId: Uuid,
    upstreamSelection?: Uuid | Uuid[],
  ): ResolvedUpstreamProxy | undefined {
    const map = this.bundleProxies.get(profileId);
    if (!map) return undefined;
    const resolveNode = (id: Uuid): ResolvedUpstreamProxy | undefined => {
      if (id === LOCAL_BACKUP_PROXY_ID) {
        return { ...resolveLocalUpstream(), label: '本地代理' };
      }
      const px = map[id];
      if (!px) return undefined;
      return {
        label: px.label,
        protocol: px.protocol === 'socks5' ? 'socks5' : 'http',
        host: px.host,
        port: px.port,
        username: px.username,
        password: px.password,
      };
    };
    const exit = resolveNode(proxyId);
    if (!exit) return undefined;
    const upstreamIds = typeof upstreamSelection === 'string'
      ? normalizeUpstreamIds([upstreamSelection])
      : normalizeUpstreamIds(upstreamSelection);
    if (upstreamIds.length === 0) return exit;
    const upstreams: NonNullable<ResolvedUpstreamProxy['upstreams']> = [];
    for (const uid of upstreamIds) {
      const hop = resolveNode(uid);
      if (!hop) return undefined;
      const { label: _label, release: _release, ...relayHop } = hop;
      upstreams.push(relayHop);
    }
    return {
      ...exit,
      upstream: upstreams.at(-1),
      upstreams,
    };
  }

  getActiveCount(): number {
    return this.activeSessions.size;
  }

  handleKernelExit(profileId: Uuid): void {
    const session = this.activeSessions.get(profileId);
    if (!session) return;
    if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);
    this.activeSessions.delete(profileId);
    this.bundleProxies.delete(profileId);
    this.releaseBundleRoutes(profileId);
    void this.cloudRequest(
      'DELETE',
      `/v1/runtime/leases/${profileId}`,
      undefined,
      { 'X-Lease-Token': session.leaseToken },
    ).catch(() => undefined);
    this.deps.emitBridgeEvent('runtime:profileStatus', {
      profileId,
      status: 'idle',
    });
  }

  /**
   * 汇总对 RPA Bridge 可见的实例列表（合并本地库与当前已登录云端工作区），
   * 并以真实内核存活状态覆盖 status，避免云端新建设备不可见或状态过期。
   */
  async listRpaProfiles(): Promise<
    Array<{
      id: Uuid;
      name: string;
      status: string;
      platformTag?: string;
      platformSiteId?: string;
      groupId?: Uuid;
      tags: string[];
      favorite: boolean;
      kernel: string;
      kernelVersion?: string;
      updatedAt: string;
    }>
  > {
    const localProfiles = await this.deps.handlers['profile:list'](undefined);
    const byId = new Map<
      Uuid,
      {
        id: Uuid;
        name: string;
        status: string;
        platformTag?: string;
        platformSiteId?: string;
        groupId?: Uuid;
        tags: string[];
        favorite: boolean;
        kernel: string;
        kernelVersion?: string;
        updatedAt: string;
      }
    >();
    for (const p of localProfiles) {
      const running = this.deps.kernel.isActive(p.id);
      byId.set(p.id, {
        id: p.id,
        name: p.name,
        status: running ? 'running' : p.status === 'running' ? 'idle' : p.status,
        platformTag: p.platformTag,
        platformSiteId: p.platformSiteId,
        groupId: p.groupId,
        tags: [...p.tags],
        favorite: p.favorite ?? false,
        kernel: p.kernel,
        kernelVersion: p.kernelVersion,
        updatedAt: p.updatedAt,
      });
    }
    if (this.authBinding) {
      try {
        const cloudProfiles = await this.cloudRequest<CloudProfile[]>('GET', '/v1/profiles');
        for (const cp of cloudProfiles) {
          if (cp.deletedAt) continue;
          const running = this.deps.kernel.isActive(cp.id);
          byId.set(cp.id, {
            id: cp.id,
            name: cp.name,
            status: running ? 'running' : 'idle',
            platformTag: cp.platformTag,
            platformSiteId: cp.platformSiteId,
            groupId: cp.groupId,
            tags: [...cp.tags],
            favorite: cp.favorite ?? false,
            kernel: cp.kernel,
            kernelVersion: cp.kernelVersion,
            updatedAt: cp.updatedAt,
          });
        }
      } catch (error) {
        this.deps.logger.warn('RPA Bridge 同步云端实例列表失败，回退本地列表', {
          error: String(error),
        });
      }
    }
    return Array.from(byId.values());
  }

  /**
   * 幂等确保指定实例已拉起并就绪：
   * 1. 已在运行则直接复用；
   * 2. 已绑定云端会话时优先走云端 launch-ticket + 原子租约锁与最新代理/登录态配置；
   * 3. 未绑定云端或云端无该记录（仅本地老库）时回退本地 profile:launch。
   */
  async ensureProfileLaunched(
    profileId: Uuid,
    options: { ignoreProxyCheck?: boolean } = {},
  ): Promise<{ profileId: Uuid; alreadyRunning: boolean; source: 'cloud' | 'local' }> {
    const inflight = this.pendingEnsureLaunch.get(profileId);
    if (inflight) return inflight;

    if (this.deps.kernel.isActive(profileId)) {
      return {
        profileId,
        alreadyRunning: true,
        source: this.activeSessions.has(profileId) ? 'cloud' : 'local',
      };
    }

    const task = (async (): Promise<{
      profileId: Uuid;
      alreadyRunning: boolean;
      source: 'cloud' | 'local';
    }> => {
      if (this.authBinding) {
        let ticket: LaunchTicketResult | undefined;
        try {
          ticket = await this.cloudRequest<LaunchTicketResult>(
            'POST',
            `/v1/profiles/${profileId}/launch-ticket`,
            {},
          );
        } catch (error) {
          // 仅在云端不存在该设备（本地老库独有）时回退本地；租约冲突等风控错误必须透传阻止双开。
          if (!(error instanceof ShadowEdgeError && error.code === 'E_PROFILE_NOT_FOUND')) {
            throw error;
          }
        }
        if (ticket?.launchTicket) {
          await this.launchCloudProfile({
            profileId,
            launchTicket: ticket.launchTicket,
            ignoreProxyCheck: options.ignoreProxyCheck,
          });
          return { profileId, alreadyRunning: false, source: 'cloud' };
        }
      }

      await this.deps.handlers['profile:launch']({
        profileId,
        ignoreProxyCheck: options.ignoreProxyCheck,
      });
      return { profileId, alreadyRunning: false, source: 'local' };
    })();

    this.pendingEnsureLaunch.set(profileId, task);
    try {
      return await task;
    } finally {
      if (this.pendingEnsureLaunch.get(profileId) === task) {
        this.pendingEnsureLaunch.delete(profileId);
      }
    }
  }

  async focusProfile(profileId: Uuid): Promise<void> {
    if (!this.deps.kernel.isActive(profileId)) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '该店铺设备当前未运行');
    }
    if (this.deps.focusProfileWindow) {
      this.deps.focusProfileWindow(profileId);
    } else {
      await this.deps.kernel.focus(profileId);
    }
    if (this.deps.kernel.supportsAutomationContext(profileId)) {
      const pages = this.deps.kernel.getAutomationContext(profileId).pages();
      const target = pages[pages.length - 1];
      if (target) {
        await target.bringToFront().catch(() => undefined);
      }
    }
  }

  async clearProfileSiteData(
    input: ProfileClearSiteDataInput,
  ): Promise<ProfileClearSiteDataResult> {
    if (
      this.deps.kernel.isActive(input.profileId) &&
      this.deps.kernel.supportsAutomationContext(input.profileId)
    ) {
      const context = this.deps.kernel.getAutomationContext(input.profileId);
      const { result, normalizedDomains, normalizedOrigins, types } = await clearContextSiteData(
        context,
        input,
      );
      const existing = this.deps.storageStateRepo.reveal(input.profileId);
      const pruned = pruneStorageStateForSite(existing, normalizedDomains, normalizedOrigins, types);
      if (pruned) {
        this.deps.storageStateRepo.save(input.profileId, pruned);
        this.deps.storageStateRepo.checkpoint(input.profileId, pruned, 'manual');
      }
      return result;
    }
    return this.deps.handlers['profile:clearSiteData'](input);
  }

  async openProfileUrl(input: ProfileOpenUrlInput): Promise<ProfileOpenUrlResult> {
    if (
      !this.deps.kernel.isActive(input.profileId) ||
      !this.deps.kernel.supportsAutomationContext(input.profileId)
    ) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '该店铺设备当前未运行');
    }
    const context = this.deps.kernel.getAutomationContext(input.profileId);
    const result = await openProfileUrl(context, input);
    if (input.focus !== false) {
      this.deps.focusProfileWindow?.(input.profileId);
    }
    return result;
  }

  /**
   * 零明文自动代填：由本机守护进程内部查找该环境绑定的云端/本地账号并兑换一次性票据，
   * 直接在运行中浏览器上下文填入表单，不向 RPA Bridge 调用方暴露密码明文。
   */
  async autofillBoundAccountForProfile(
    input: {
      profileId: Uuid;
      accountId?: Uuid;
    } & AutofillSiteOptions,
  ): Promise<{ accountFound: boolean; result?: AccountAutofillResult }> {
    if (
      !this.deps.kernel.isActive(input.profileId) ||
      !this.deps.kernel.supportsAutomationContext(input.profileId)
    ) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '该店铺设备当前未运行');
    }
    const context = this.deps.kernel.getAutomationContext(input.profileId);
    const activePageOrigin = (() => {
      const pages = context.pages();
      for (let i = pages.length - 1; i >= 0; i -= 1) {
        try {
          const url = new URL(pages[i]!.url());
          if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
        } catch {
          // ignore
        }
      }
      return input.targetOrigin;
    })();

    // 1. 优先从已登录云端工作区查该店铺绑定的加密账号并走一次性票据兑换。
    if (this.authBinding) {
      try {
        const raw = await this.cloudRequest<
          | Array<{
              id: Uuid;
              profileId: Uuid;
              siteOrigin: string;
              username: string;
              hasPassword?: boolean;
            }>
          | {
              accounts?: Array<{
                id: Uuid;
                profileId: Uuid;
                siteOrigin: string;
                username: string;
                hasPassword?: boolean;
              }>;
            }
        >('GET', `/v1/accounts?profileId=${encodeURIComponent(input.profileId)}`);
        const items = Array.isArray(raw) ? raw : (raw.accounts ?? []);
        const candidates = items.filter((item) => item.profileId === input.profileId);
        const picked =
          (input.accountId ? candidates.find((item) => item.id === input.accountId) : undefined) ??
          candidates.find(
            (item) =>
              item.hasPassword !== false &&
              activePageOrigin &&
              isOriginAllowedForCredential(activePageOrigin, item.siteOrigin, input),
          ) ??
          candidates.find((item) => item.hasPassword !== false) ??
          candidates[0];
        if (picked) {
          const ticket = await this.cloudRequest<{ autofillTicket: string }>(
            'POST',
            `/v1/accounts/${encodeURIComponent(picked.id)}/autofill-ticket`,
            {},
          );
          const payload = await this.cloudRequest<{
            accountId: Uuid;
            profileId: Uuid;
            siteOrigin: string;
            username: string;
            password?: string;
            totpSecret?: string;
          }>('POST', '/v1/runtime/autofill-payload', {
            autofillTicket: ticket.autofillTicket,
          });
          const result = await autofillContextCredentials(context, payload, input);
          return { accountFound: true, result };
        }
      } catch (error) {
        this.deps.logger.warn('云端账号查询或票据兑换失败，回退检查本地加密凭据', {
          profileId: input.profileId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 2. 回退到本地加密凭据仓储（离线或纯本地模式）。
    const localItems = this.deps.accountRepo.list(input.profileId);
    const localPicked =
      (input.accountId ? localItems.find((item) => item.id === input.accountId) : undefined) ??
      localItems.find(
        (item) =>
          activePageOrigin && isOriginAllowedForCredential(activePageOrigin, item.origin, input),
      ) ??
      localItems[0];
    if (!localPicked) {
      return { accountFound: false };
    }
    const revealed = this.deps.accountRepo.reveal(localPicked.id);
    const result = await autofillContextCredentials(
      context,
      {
        accountId: revealed.credential.id,
        profileId: revealed.credential.profileId,
        siteOrigin: revealed.credential.origin,
        username: revealed.credential.username,
        password: revealed.password,
        totpSecret: revealed.totpSecret,
        usernameSelector: revealed.credential.usernameSelector,
        passwordSelector: revealed.credential.passwordSelector,
        submitSelector: revealed.credential.submitSelector,
        totp: revealed.credential.totp,
      },
      input,
    );
    return { accountFound: true, result };
  }

  async shutdown(): Promise<void> {
    for (const session of this.activeSessions.values()) {
      if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);
    }
    for (const profileId of Array.from(this.activeSessions.keys())) {
      await this.closeCloudProfile(profileId).catch(() => undefined);
    }
  }

  createHandlers(): LocalBridgeHandlers {
    return {
      'runtime:getCapabilities': () => {
        const ks = this.deps.kernelRuntime.getStatus();
        return {
          bridgeVersion: '1.0.0',
          shellKind: this.deps.shellKind ?? 'electron-thin',
          appVersion: this.deps.appVersion,
          platform: currentPlatform(),
          arch: process.arch,
          deviceId: this.deps.deviceId,
          kernelVersion: this.deps.getKernelVersion?.(),
          kernelReady: ks.available,
          features: [
            'profile.launch.v1',
            'profile.siteData.v1',
            'proxy.chain.v1',
            'proxy.failover.v1',
            'proxy.clashVerge.v1',
            'proxy.systemUpstream.v1',
            'account.autofill.v1',
            'passkey.v1',
            'rpa.local.v1',
            'kernel.update.v1',
            'migration.localWorkspace.v1',
          ],
        };
      },

      'runtime:detectSystemProxy': () => detectSystemProxy(),

      'runtime:syncAuthSession': (input: SyncAuthSessionInput) => {
        const previousOwner = this.authBinding?.ownerId;
        if (
          previousOwner &&
          previousOwner !== input.ownerScope.ownerId &&
          this.activeSessions.size > 0
        ) {
          throw new ShadowEdgeError(
            'E_PROFILE_BUSY',
            '当前仍有运行中的隔离设备，请先安全关闭后再切换工作空间或账号',
          );
        }
        this.authBinding = {
          apiBaseUrl: input.apiBaseUrl.replace(/\/+$/, ''),
          accessToken: input.accessToken,
          refreshToken: input.refreshToken,
          ownerType: input.ownerScope.ownerType,
          ownerId: input.ownerScope.ownerId,
          userId: input.session.user.id,
        };
        void this.flushPendingStateOutbox().catch(() => undefined);
        return {
          boundOwnerId: input.ownerScope.ownerId,
          activeProfileIds: Array.from(this.activeSessions.keys()),
        };
      },

      'runtime:clearAuthSession': async (input) => {
        if (this.activeSessions.size > 0) {
          if (!input?.forceCloseActive) {
            throw new ShadowEdgeError(
              'E_PROFILE_BUSY',
              '退出登录前请先关闭当前运行中的店铺隔离设备',
            );
          }
          for (const id of Array.from(this.activeSessions.keys())) {
            await this.closeCloudProfile(id);
          }
        }
        this.authBinding = undefined;
      },

      'runtime:listActive': (): ActiveProfileRuntimeView[] => {
        const views: ActiveProfileRuntimeView[] = [];
        for (const s of this.activeSessions.values()) {
          views.push({
            profileId: s.profileId,
            ownerId: s.ownerId,
            status: 'running',
            startedAt: s.startedAt,
            exitIp: s.exitIp,
            leaseExpiresAt: s.leaseExpiresAt,
            configOutdated: s.configOutdated,
            proxyStatus: this.deps.kernel.getProxyStatus(s.profileId),
          });
        }
        return views;
      },

      'profile:launch': async (input) => this.launchCloudProfile(input),

      'profile:launchMany': async ({ items, concurrency = 3 }) => {
        const results = new Array(items.length);
        const limit = Math.max(1, Math.min(concurrency, 6));
        let cursor = 0;
        const worker = async () => {
          while (cursor < items.length) {
            const idx = cursor++;
            const item = items[idx]!;
            try {
              const value = await this.launchCloudProfile(item);
              results[idx] = { ok: true as const, value };
            } catch (error) {
              results[idx] = { ok: false as const, error: toErrorPayload(error) };
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
        return results;
      },

      'profile:focus': async (profileId) => this.focusProfile(profileId),

      'profile:clearSiteData': async (input) => this.clearProfileSiteData(input),

      'profile:openUrl': async (input) => this.openProfileUrl(input),

      'profile:close': async (profileId) => this.closeCloudProfile(profileId),

      'profile:closeMany': async (profileIds) => {
        const out = [];
        for (const profileId of profileIds) {
          try {
            await this.closeCloudProfile(profileId);
            out.push({ ok: true as const, value: { profileId } });
          } catch (error) {
            out.push({ ok: false as const, error: toErrorPayload(error) });
          }
        }
        return out;
      },

      'profile:getProxyStatus': (profileId) => this.deps.handlers['profile:getProxyStatus'](profileId),
      'profile:restorePrimaryProxy': (profileId) =>
        this.deps.handlers['profile:restorePrimaryProxy'](profileId),
      'profile:checkProxyChain': (profileId) =>
        this.deps.handlers['profile:checkProxyChain'](profileId),
      'profile:healthCheck': async (input) => {
        const auth = this.requireAuth();
        const bundle = await this.cloudRequest<CloudProfileHealthCheckBundle>(
          'POST',
          '/v1/runtime/profile-health-bundle',
          { checkTicket: input.checkTicket },
        );
        if (
          bundle.profile.proxyUpstreamIds.includes(SYSTEM_UPSTREAM_PROXY_ID) ||
          bundle.profile.backupProxyUpstreamIds.includes(SYSTEM_UPSTREAM_PROXY_ID)
        ) {
          bundle.resolvedProxies[SYSTEM_UPSTREAM_PROXY_ID] = await this.resolveSystemUpstreamOrThrow();
        }
        return runProfileHealthCheck(bundle, {
          ownerId: auth.ownerId,
          resolveEndpoint: (px) => this.resolveCloudProxyEndpoint(px),
          onProxyChecked: async (proxyId, health) => {
            if (proxyId === SYSTEM_UPSTREAM_PROXY_ID) return;
            await this.cloudRequest('PUT', `/v1/proxies/${proxyId}/health`, health);
          },
        });
      },
      'profile:listDownloads': (profileId) =>
        this.deps.handlers['profile:listDownloads']({ profileId }),
      'profile:openDownloadsFolder': (profileId) =>
        this.deps.handlers['profile:openDownloadsFolder']({ profileId }),
      'profile:showDownloadInFolder': (input) =>
        this.deps.handlers['profile:showDownloadInFolder'](input),

      'proxy:checkRoute': async (input) => {
        const px = await this.cloudRequest<ResolvedLaunchProxy>(
          'POST',
          '/v1/runtime/probe-proxy',
          { probeTicket: input.probeTicket },
        );
        const resolved = await this.resolveCloudProxyEndpoint(px);
        try {
          const ep = resolved.proxy;
          const cred: ProxyCredential = {
            id: ep.id,
            orgId: this.requireAuth().ownerId,
            label: ep.label,
            protocol: ep.protocol,
            host: ep.host,
            port: ep.port,
            username: ep.username,
            tags: [],
          };
          return await checkProxyHealth(cred, ep.password);
        } finally {
          await resolved.release?.().catch(() => undefined);
        }
      },

      'proxy:checkDraft': (input) => this.deps.handlers['proxy:checkDraft'](input),
      'clashVerge:listNodes': () => this.deps.handlers['clashVerge:listNodes'](undefined),
      'clashVerge:syncCloudProxy': async (input) => {
        const nodeName = input.nodeName.trim();
        if (!nodeName) {
          throw new ShadowEdgeError('E_PROXY_INVALID', 'Clash 节点名称不能为空');
        }
        if (!this.deps.mihomoRoutes) {
          throw new ShadowEdgeError('E_PROXY_PROVIDER_UNAVAILABLE', '本地 Mihomo 路由服务未启用');
        }
        const nodeConfig = await this.deps.mihomoRoutes.exportNodeConfig(nodeName);
        const label = input.label?.trim() || `Clash · ${nodeName}`;
        return this.cloudRequest<CloudProxy>('POST', '/v1/proxies', {
          id: input.proxyId,
          label,
          protocol: 'http',
          host: '127.0.0.1',
          port: 0,
          provider: 'clash-verge',
          externalRef: nodeName,
          clashNodeConfig: nodeConfig,
          tags: ['clash-verge'],
          source: 'byo',
        });
      },

      'account:autofill': async (input) => {
        const payload = await this.cloudRequest<{
          accountId: Uuid;
          profileId: Uuid;
          siteOrigin: string;
          username: string;
          password?: string;
          totpSecret?: string;
        }>('POST', '/v1/runtime/autofill-payload', { autofillTicket: input.autofillTicket });

        if (
          !this.deps.kernel.isActive(payload.profileId) ||
          !this.deps.kernel.supportsAutomationContext(payload.profileId)
        ) {
          throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '该店铺设备当前未运行');
        }
        const context = this.deps.kernel.getAutomationContext(payload.profileId);
        return autofillContextCredentials(context, payload, {
          submit: input.submit,
          targetOrigin: input.targetOrigin,
          allowedDomains: input.allowedDomains,
          preFillClickSelectors: input.preFillClickSelectors,
          submitSelector: input.submitSelector,
        });
      },

      'passkey:register': ({ accountId }) => this.deps.handlers['passkey:register']({ accountId }),
      'passkey:cancelRegistration': ({ accountId }) =>
        this.deps.handlers['passkey:cancelRegistration']({ accountId }),

      'rpa:run': (input) => this.deps.handlers['rpa:run'](input),
      'rpa:startRecording': (input) => this.deps.handlers['rpa:startRecording'](input),
      'rpa:stopRecording': (profileId) => this.deps.handlers['rpa:stopRecording'](profileId),
      'rpa:cancel': (runId) => this.deps.handlers['rpa:cancel'](runId),
      'rpa:openArtifact': (input) => this.deps.handlers['rpa:openArtifact'](input),

      'kernel:getStatus': () => this.deps.handlers['kernel:getStatus'](undefined),
      'kernelUpdate:getState': () => this.deps.handlers['kernelUpdate:getState'](undefined),
      'kernelUpdate:check': () => this.deps.handlers['kernelUpdate:check'](undefined),
      'kernelUpdate:download': (input) => this.deps.handlers['kernelUpdate:download'](input),
      'kernelUpdate:installPending': () =>
        this.deps.handlers['kernelUpdate:installPending'](undefined),
      'kernelUpdate:cancel': () => this.deps.handlers['kernelUpdate:cancel'](undefined),

      'migration:inspectLocal': (): LocalMigrationSummary => {
        const profiles = this.deps.profileRepo.list({ view: 'active' });
        const groups = this.deps.groupRepo.list();
        const proxies = this.deps.proxyRepo.list();
        const accounts = this.deps.accountRepo.listAll();
        const row = this.deps.db.db
          .prepare('SELECT value FROM meta WHERE key=?')
          .get('migrated_to_cloud_at') as { value?: string } | undefined;
        return {
          hasLegacyData: profiles.length > 0 || proxies.length > 0 || accounts.length > 0,
          alreadyMigratedAt: row?.value,
          profileCount: profiles.length,
          groupCount: groups.length,
          proxyCount: proxies.length,
          accountCount: accounts.length,
          storageStateCount: profiles.filter((p) => Boolean(this.deps.storageStateRepo.reveal(p.id)))
            .length,
        };
      },

      'migration:uploadLocal': async (): Promise<LocalMigrationResult> => {
        const groups = this.deps.groupRepo.list();
        const proxies = await Promise.all(
          this.deps.proxyRepo.list().map(async (px) => {
            let clashNodeConfig: string | undefined;
            if (px.provider === 'clash-verge' && px.externalRef && this.deps.mihomoRoutes) {
              clashNodeConfig = await this.deps.mihomoRoutes
                .exportNodeConfig(px.externalRef)
                .catch(() => undefined);
            }
            return {
              id: px.id,
              label: px.label,
              protocol: px.protocol,
              host: px.host,
              port: px.port,
              username: px.username,
              password: this.deps.proxyRepo.reveal(px.id),
              provider: px.provider,
              externalRef: px.externalRef,
              clashNodeConfig,
              tags: px.tags,
              source: 'byo' as const,
            };
          }),
        );
        const profiles = this.deps.profileRepo.list({ view: 'active' }).map((p) => ({
          id: p.id,
          name: p.name,
          groupId: p.groupId,
          notes: p.notes,
          platformTag: p.platformTag,
          platformSiteId: p.platformSiteId,
          tags: p.tags,
          favorite: p.favorite ?? false,
          kernel: p.kernel,
          kernelVersion: p.kernelVersion,
          fingerprint: p.fingerprint,
          appearance: p.appearance,
          startupUrls: p.startupUrls ?? [],
          proxyId: p.proxyId,
          proxyUpstreamIds: p.proxyUpstreamIds ?? [],
          backupProxyId: p.backupProxyId,
          backupProxyUpstreamIds: p.backupProxyUpstreamIds ?? [],
          proxyFailover: p.proxyFailover,
        }));
        const accounts = this.deps.accountRepo.listAll().map((a) => {
          const revealed = this.deps.accountRepo.reveal(a.id);
          return {
            id: a.id,
            profileId: a.profileId,
            label: a.label,
            siteOrigin: a.origin,
            username: a.username,
            password: revealed.password,
            totpSecret: revealed.totpSecret,
          };
        });

        const res = await this.cloudRequest<{
          importedGroups: number;
          importedProxies: number;
          importedProfiles: number;
          importedAccounts: number;
          migratedAt: string;
        }>('POST', '/v1/migration/import-local', { groups, proxies, profiles, accounts });

        this.deps.db.db
          .prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
          .run('migrated_to_cloud_at', res.migratedAt);

        return { ...res, uploadedStates: 0 };
      },
    };
  }

  private async launchCloudProfile(input: {
    profileId: Uuid;
    launchTicket: string;
    ignoreProxyCheck?: boolean;
  }) {
    const auth = this.requireAuth();
    this.deps.emitBridgeEvent('runtime:profileStatus', {
      profileId: input.profileId,
      status: 'launching',
      stage: 'fingerprint-audit',
      stageStatus: 'running',
      detail: '兑换云端启动包并获取原子租约…',
    });

    const bundle = await this.cloudRequest<CloudLaunchBundle>('POST', '/v1/runtime/launch-bundle', {
      launchTicket: input.launchTicket,
    });
    const resolvedMap: Record<Uuid, ResolvedLaunchProxy> = {};
    const routeReleases: Array<() => Promise<void>> = [];
    try {
      if (
        bundle.profile.proxyUpstreamIds.includes(SYSTEM_UPSTREAM_PROXY_ID) ||
        bundle.profile.backupProxyUpstreamIds.includes(SYSTEM_UPSTREAM_PROXY_ID)
      ) {
        resolvedMap[SYSTEM_UPSTREAM_PROXY_ID] = await this.resolveSystemUpstreamOrThrow();
      }
      for (const [pid, rawPx] of Object.entries(bundle.resolvedProxies)) {
        if (rawPx.provider === 'clash-verge') {
          const ep = await this.resolveCloudProxyEndpoint(rawPx);
          resolvedMap[pid] = ep.proxy;
          if (ep.release) routeReleases.push(ep.release);
        } else {
          resolvedMap[pid] = rawPx;
        }
      }
    } catch (error) {
      await Promise.all(routeReleases.map((fn) => fn().catch(() => undefined)));
      await this.cloudRequest(
        'DELETE',
        `/v1/runtime/leases/${input.profileId}`,
        undefined,
        { 'X-Lease-Token': bundle.leaseToken },
      ).catch(() => undefined);
      this.deps.emitBridgeEvent('runtime:profileStatus', {
        profileId: input.profileId,
        status: 'error',
        stage: 'proxy-gate',
        stageStatus: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    this.bundleProxies.set(input.profileId, resolvedMap);
    if (routeReleases.length > 0) {
      this.bundleRouteReleases.set(input.profileId, routeReleases);
    }

    const workspaceProfileDir = join(
      this.deps.dataDir,
      'workspaces',
      auth.ownerId,
      'profiles',
      bundle.profile.id,
    );
    const hadExistingDirectory = existsSync(workspaceProfileDir);
    mkdirSync(workspaceProfileDir, { recursive: true });
    const runtimeProfile = toRuntimeBrowserProfile(bundle.profile, workspaceProfileDir);

    let primaryExitIp: string | undefined;
    try {
      // 阶段 2：按代际比对云端最新登录态快照（命中本机缓存则 0 下载）
      let pendingState = this.deps.storageStateRepo.reveal(bundle.profile.id);
      const localGen = this.readLocalStateGen(auth.ownerId, bundle.profile.id);
      if (bundle.latestStateGeneration > localGen) {
        this.deps.emitBridgeEvent('runtime:profileStatus', {
          profileId: input.profileId,
          status: 'launching',
          stage: 'lease-and-state',
          stageStatus: 'running',
          detail: `同步云端最新加密登录态 v${bundle.latestStateGeneration}…`,
        });
        const downloaded = await this.cloudRequest<{
          meta: CloudProfileStateMeta;
          state: BrowserStorageState;
        }>('GET', `/v1/runtime/profile-states/${bundle.profile.id}/latest`);
        pendingState = downloaded.state;
        this.deps.storageStateRepo.save(bundle.profile.id, downloaded.state);
        this.writeLocalStateGen(auth.ownerId, bundle.profile.id, downloaded.meta.generation);
      } else {
        this.deps.emitBridgeEvent('runtime:profileStatus', {
          profileId: input.profileId,
          status: 'launching',
          stage: 'lease-and-state',
          stageStatus: 'passed',
          detail:
            bundle.latestStateGeneration > 0
              ? `命中本机加密登录态缓存 v${localGen}（0 下载）`
              : '租约已锁定，准备执行出口探测…',
        });
      }

      this.deps.emitBridgeEvent('runtime:profileStatus', {
        profileId: input.profileId,
        status: 'launching',
        stage: 'proxy-gate',
        stageStatus: 'running',
        detail: '执行指纹一致性审计与代理出口地理对齐…',
      });

      await runLaunchGate(
        { profile: runtimeProfile, ignoreProxyCheck: input.ignoreProxyCheck },
        {
          checkProxy: async (proxyId): Promise<ProxyHealth> => {
            const resolveGateNode = (id: Uuid): ResolvedLaunchProxy => {
              if (id === LOCAL_BACKUP_PROXY_ID) {
                const local = resolveLocalUpstream();
                return {
                  id: LOCAL_BACKUP_PROXY_ID,
                  label: '本地代理',
                  protocol: local.protocol,
                  host: local.host,
                  port: local.port,
                  provider: 'manual',
                  source: 'byo',
                };
              }
              const found = resolvedMap[id];
              if (!found) {
                throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '启动包缺少引用的代理凭据');
              }
              return found;
            };

            const px = resolveGateNode(proxyId);
            const hopIds =
              proxyId === runtimeProfile.proxyId
                ? (runtimeProfile.proxyUpstreamIds ?? [])
                : proxyId === runtimeProfile.backupProxyId
                  ? (runtimeProfile.backupProxyUpstreamIds ?? [])
                  : [];
            const upstreams: UpstreamHop[] = hopIds.map((uid) => {
              const upx = resolveGateNode(uid);
              return {
                protocol: upx.protocol === 'socks5' ? 'socks5' : 'http',
                host: upx.host,
                port: upx.port,
                username: upx.username,
                password: upx.password,
              };
            });
            const health = await checkProxyHealth(
              {
                id: px.id,
                orgId: auth.ownerId,
                label: px.label,
                protocol: px.protocol,
                host: px.host,
                port: px.port,
                username: px.username,
                tags: [],
              },
              px.password,
              upstreams.length > 0 ? { upstreams } : undefined,
            );
            if (proxyId === runtimeProfile.proxyId && health.reachable) {
              primaryExitIp = health.exitIp;
            }
            return health;
          },
        },
      );

      this.deps.emitBridgeEvent('runtime:profileStatus', {
        profileId: input.profileId,
        status: 'launching',
        stage: 'kernel-start',
        stageStatus: 'running',
        detail: '签发短期启动令牌并拉起独立补丁 Chromium 内核…',
      });

      const launchResult = await this.deps.kernel.launch(runtimeProfile, {
        profileId: runtimeProfile.id,
        primaryExitIp,
      });

      if (this.deps.kernel.supportsAutomationContext(runtimeProfile.id)) {
        try {
          await restoreOrCheckpointState(
            this.deps.kernel,
            runtimeProfile.id,
            hadExistingDirectory,
            pendingState,
            (state) => this.deps.storageStateRepo.save(runtimeProfile.id, state),
          );
          const context = this.deps.kernel.getAutomationContext(runtimeProfile.id);
          await openStartupPages(
            context,
            resolveStartupUrls(STARTUP_IP_CHECK_URL, runtimeProfile.startupUrls ?? [], pendingState),
            { forceInitialNavigation: true, timeoutMs: 10000 },
          );
          if (pendingState && !hadExistingDirectory) {
            await restoreSessionStorage(context, pendingState);
          }
        } catch (stateErr) {
          this.deps.logger.warn('恢复云端登录态或启动页部分失败，环境保持运行', {
            profileId: runtimeProfile.id,
            error: String(stateErr),
          });
        }
      }

      const session: ActiveCloudSession = {
        profileId: runtimeProfile.id,
        ownerId: auth.ownerId,
        leaseToken: bundle.leaseToken,
        leaseExpiresAt: bundle.leaseExpiresAt,
        startedAt: launchResult.startedAt,
        exitIp: primaryExitIp,
      };
      session.heartbeatTimer = setInterval(() => {
        void this.tickLeaseHeartbeat(session);
      }, 30_000);
      session.heartbeatTimer.unref();
      this.activeSessions.set(runtimeProfile.id, session);

      this.deps.emitBridgeEvent('runtime:profileStatus', {
        profileId: runtimeProfile.id,
        status: 'running',
        stage: 'kernel-start',
        stageStatus: 'passed',
        exitIp: primaryExitIp,
        leaseExpiresAt: bundle.leaseExpiresAt,
      });
      return launchResult;
    } catch (error) {
      this.bundleProxies.delete(input.profileId);
      this.releaseBundleRoutes(input.profileId);
      await this.cloudRequest(
        'DELETE',
        `/v1/runtime/leases/${input.profileId}`,
        undefined,
        { 'X-Lease-Token': bundle.leaseToken },
      ).catch(() => undefined);
      this.deps.emitBridgeEvent('runtime:profileStatus', {
        profileId: input.profileId,
        status: 'error',
        stage: 'proxy-gate',
        stageStatus: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async tickLeaseHeartbeat(session: ActiveCloudSession): Promise<void> {
    if (!this.activeSessions.has(session.profileId)) return;
    try {
      const res = await this.cloudRequest<LeaseHeartbeatResult>(
        'POST',
        `/v1/runtime/leases/${session.profileId}/heartbeat`,
        { leaseToken: session.leaseToken },
      );
      session.leaseExpiresAt = res.expiresAt;
      session.configOutdated = res.configOutdated;
      if (res.status === 'revoked') {
        this.deps.emitBridgeEvent('runtime:sessionRevoked', {
          reason: 'lease_revoked',
          profileIds: [session.profileId],
          detail: '管理员已收回该店铺租约，本地将安全停止该隔离设备',
        });
        await this.closeCloudProfile(session.profileId);
        return;
      }
      if (res.configOutdated) {
        this.deps.emitBridgeEvent('runtime:profileStatus', {
          profileId: session.profileId,
          status: 'running',
          exitIp: session.exitIp,
          leaseExpiresAt: res.expiresAt,
          configOutdated: true,
        });
      }
    } catch (error) {
      this.deps.logger.warn('租约心跳续期失败（断网容错，保持运行中）', {
        profileId: session.profileId,
        error: String(error),
      });
    }
  }

  private async closeCloudProfile(profileId: Uuid): Promise<void> {
    const session = this.activeSessions.get(profileId);
    if (session?.heartbeatTimer) clearInterval(session.heartbeatTimer);
    let captured: BrowserStorageState | undefined;
    try {
      if (this.deps.kernel.isActive(profileId)) {
        await this.deps.kernel.close(profileId, {
          beforeClose: async (context) => {
            try {
              captured = await captureStorageState(context);
            } catch (error) {
              this.deps.logger.warn('关窗捕获登录态快照失败，跳过本次云端上传', {
                profileId,
                error: String(error),
              });
            }
          },
        });
      }
      if (captured) {
        // 先落本机加密检查点，确保断网时零登录态丢失，再同步云端。
        this.deps.storageStateRepo.checkpoint(profileId, captured, 'close');
        await this.uploadStateOrQueue(session?.ownerId ?? this.authBinding?.ownerId, profileId, captured);
      }
    } finally {
      this.activeSessions.delete(profileId);
      this.bundleProxies.delete(profileId);
      this.releaseBundleRoutes(profileId);
      if (session) {
        await this.cloudRequest(
          'DELETE',
          `/v1/runtime/leases/${profileId}`,
          undefined,
          { 'X-Lease-Token': session.leaseToken },
        ).catch(() => undefined);
      }
      this.deps.emitBridgeEvent('runtime:profileStatus', {
        profileId,
        status: 'idle',
      });
    }
  }

  private releaseBundleRoutes(profileId: Uuid): void {
    const releases = this.bundleRouteReleases.get(profileId);
    if (!releases) return;
    this.bundleRouteReleases.delete(profileId);
    for (const fn of releases) {
      void fn().catch(() => undefined);
    }
  }

  /** 将「跟随本机代理」哨兵解析为当前电脑实时可达的系统代理端点；不可达时严格阻断，绝不静默直连。 */
  private async resolveSystemUpstreamOrThrow(): Promise<ResolvedLaunchProxy> {
    const sys = await detectSystemProxy();
    if (!sys.detected || !sys.reachable || !sys.host || !sys.port) {
      throw new ShadowEdgeError(
        'E_PROXY_UNREACHABLE',
        sys.detected && sys.host && sys.port
          ? `本机系统代理 (${sys.host}:${sys.port}) 不可达：${sys.error ?? '请检查代理软件是否正在运行'}`
          : (sys.error ?? '未检测到本机系统代理，请先开启本机代理软件后再启动店铺'),
        { retryable: true },
      );
    }
    return {
      id: SYSTEM_UPSTREAM_PROXY_ID,
      label: `本机系统代理 (${sys.host}:${sys.port})`,
      protocol: sys.protocol ?? 'http',
      host: sys.host,
      port: sys.port,
      provider: 'manual',
      source: 'byo',
    };
  }

  /**
   * 将云端代理（含 clash-verge 跨机同步节点）解析为本地可直连的代理端点。
   * 优先使用云端加密同步的 clashNodeConfig；若老节点尚未同步配置，则回退查本机 Clash Verge 订阅。
   */
  private async resolveCloudProxyEndpoint(
    px: ResolvedLaunchProxy,
  ): Promise<{ proxy: ResolvedLaunchProxy; release?: () => Promise<void> }> {
    if (px.provider !== 'clash-verge') {
      return { proxy: px };
    }
    if (!this.deps.mihomoRoutes) {
      throw new ShadowEdgeError('E_PROXY_PROVIDER_UNAVAILABLE', '本地 Mihomo 路由服务未启用', { retryable: true });
    }
    if (px.clashNodeConfig) {
      const lease = await this.deps.mihomoRoutes.acquireNodeConfig(px.id, px.clashNodeConfig);
      return {
        proxy: {
          ...px,
          protocol: lease.endpoint.protocol,
          host: lease.endpoint.host,
          port: lease.endpoint.port,
          username: undefined,
          password: undefined,
        },
        release: lease.release,
      };
    }
    if (!px.externalRef) {
      throw new ShadowEdgeError('E_PROXY_INVALID', `Clash 节点「${px.label}」缺少节点名引用`);
    }
    try {
      const lease = await this.deps.mihomoRoutes.acquire(px.externalRef);
      return {
        proxy: {
          ...px,
          protocol: lease.endpoint.protocol,
          host: lease.endpoint.host,
          port: lease.endpoint.port,
          username: undefined,
          password: undefined,
        },
        release: lease.release,
      };
    } catch {
      throw new ShadowEdgeError(
        'E_PROXY_PROVIDER_UNAVAILABLE',
        `Clash 节点「${px.externalRef}」尚未同步跨机配置，且本机未找到同名订阅节点；请在原配置电脑的「代理管理」中点击「同步本机配置」`,
        { retryable: true },
      );
    }
  }

  private stateGenKey(ownerId: Uuid, profileId: Uuid): string {
    return `cloud_state_gen:${ownerId}:${profileId}`;
  }

  private stateOutboxKey(ownerId: Uuid, profileId: Uuid): string {
    return `cloud_state_outbox:${ownerId}:${profileId}`;
  }

  private readLocalStateGen(ownerId: Uuid, profileId: Uuid): number {
    const row = this.deps.db.db
      .prepare('SELECT value FROM meta WHERE key=?')
      .get(this.stateGenKey(ownerId, profileId)) as { value?: string } | undefined;
    const parsed = Number(row?.value ?? '0');
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private writeLocalStateGen(ownerId: Uuid, profileId: Uuid, gen: number): void {
    this.deps.db.db
      .prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
      .run(this.stateGenKey(ownerId, profileId), String(gen));
  }

  private async uploadStateOrQueue(
    ownerId: Uuid | undefined,
    profileId: Uuid,
    state: BrowserStorageState,
  ): Promise<void> {
    if (!ownerId) return;
    this.deps.emitBridgeEvent('runtime:stateSyncChanged', {
      profileId,
      status: 'uploading',
    });
    try {
      const meta = await this.cloudRequest<CloudProfileStateMeta>(
        'POST',
        `/v1/runtime/profile-states/${profileId}`,
        {
          reason: 'close',
          cookieCount: state.cookies.length,
          originCount: state.origins.length,
          opfsFileCount: countOpfsFiles(state),
          openTabCount: state.openTabs?.length ?? 0,
          state,
        },
      );
      this.writeLocalStateGen(ownerId, profileId, meta.generation);
      this.deps.db.db
        .prepare('DELETE FROM meta WHERE key=?')
        .run(this.stateOutboxKey(ownerId, profileId));
      this.deps.emitBridgeEvent('runtime:stateSyncChanged', {
        profileId,
        status: 'synced',
        generation: meta.generation,
      });
    } catch (error) {
      this.deps.db.db
        .prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
        .run(this.stateOutboxKey(ownerId, profileId), new Date().toISOString());
      this.deps.emitBridgeEvent('runtime:stateSyncChanged', {
        profileId,
        status: 'queued_offline',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async flushPendingStateOutbox(): Promise<void> {
    const auth = this.authBinding;
    if (!auth) return;
    const prefix = `cloud_state_outbox:${auth.ownerId}:`;
    const rows = this.deps.db.db
      .prepare('SELECT key FROM meta WHERE key LIKE ?')
      .all(`${prefix}%`) as Array<{ key: string }>;
    for (const row of rows) {
      const profileId = row.key.slice(prefix.length);
      const state = this.deps.storageStateRepo.reveal(profileId);
      if (!state) {
        this.deps.db.db.prepare('DELETE FROM meta WHERE key=?').run(row.key);
        continue;
      }
      await this.uploadStateOrQueue(auth.ownerId, profileId, state);
    }
  }

  private requireAuth(): CloudAuthBinding {
    if (!this.authBinding) {
      throw new ShadowEdgeError('E_AUTH_REQUIRED', '本地引擎尚未绑定云端登录态，请先登录控制台');
    }
    return this.authBinding;
  }

  private async tryRefreshAuthBinding(staleAccessToken: string): Promise<boolean> {
    const auth = this.authBinding;
    if (!auth || !auth.refreshToken) return false;
    if (auth.accessToken !== staleAccessToken) return true;
    if (this.refreshAuthInFlight) return this.refreshAuthInFlight;

    const pending = (async (): Promise<boolean> => {
      const current = this.authBinding;
      if (!current || !current.refreshToken) return false;
      const base = current.apiBaseUrl.replace(/\/+$/, '');
      const candidates: Array<{ url: string; body: Record<string, string>; mode: 'eco' | 'native' }> = [];
      if (/\/se-api$/i.test(base)) {
        candidates.push({
          url: `${base.replace(/\/se-api$/i, '')}/eco-api/v1/auth/refresh`,
          body: { refresh_token: current.refreshToken },
          mode: 'eco',
        });
      }
      candidates.push({
        url: `${base}/v1/auth/refresh`,
        body: { refreshToken: current.refreshToken },
        mode: 'native',
      });

      for (const candidate of candidates) {
        try {
          const resp = await this.deps.fetchImpl(candidate.url, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify(candidate.body),
          });
          if (!resp.ok) continue;
          const data = (await resp.json().catch(() => undefined)) as
            | {
                access_token?: string;
                refresh_token?: string;
                accessToken?: string;
                refreshToken?: string;
              }
            | undefined;
          const nextAccess =
            candidate.mode === 'eco' ? data?.access_token : data?.accessToken ?? data?.access_token;
          const nextRefresh =
            candidate.mode === 'eco'
              ? data?.refresh_token
              : data?.refreshToken ?? data?.refresh_token;
          if (!nextAccess) continue;
          if (this.authBinding && this.authBinding.ownerId === current.ownerId) {
            this.authBinding = {
              ...this.authBinding,
              accessToken: nextAccess,
              refreshToken: nextRefresh || this.authBinding.refreshToken,
            };
            this.deps.logger.info('本地引擎云端访问令牌已自动续期', {
              mode: candidate.mode,
              ownerId: current.ownerId,
            });
            return true;
          }
          return false;
        } catch {
          // try next refresh endpoint
        }
      }
      return false;
    })();

    this.refreshAuthInFlight = pending;
    try {
      return await pending;
    } finally {
      this.refreshAuthInFlight = undefined;
    }
  }

  private async cloudRequest<T = void>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    retried = false,
  ): Promise<T> {
    const auth = this.requireAuth();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Owner-Type': auth.ownerType,
      'X-Owner-ID': auth.ownerId,
      ...extraHeaders,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await this.deps.fetchImpl(`${auth.apiBaseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 && !retried && auth.refreshToken) {
      const refreshed = await this.tryRefreshAuthBinding(auth.accessToken);
      if (refreshed) {
        return this.cloudRequest<T>(method, path, body, extraHeaders, true);
      }
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    if (!response.ok) {
      throw new ShadowEdgeError(
        (parsed?.code as ShadowEdgeError['code']) ?? 'E_INTERNAL',
        (parsed?.message as string) ?? `云端请求失败 (${response.status})`,
        { retryable: Boolean(parsed?.retryable) },
      );
    }
    return parsed as T;
  }
}

export { LOCAL_BRIDGE_CHANNELS };
