import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type {
  AccountAutofillResult,
  BrowserProfile,
  BrowserStorageState,
  AccountCredential,
  ErrorPayload,
  FingerprintProfile,
  IpcApi,
  IpcChannel,
  IpcEventName,
  IpcEvents,
  LaunchResult,
  Logger,
  OrganizationCurrentContext,
  OrganizationCurrentResult,
  OrganizationDirectory,
  OrganizationInvitation,
  OrganizationMemberView,
  PendingOrganizationInvitation,
  ProfileClearSiteDataInput,
  ProfileClearSiteDataResult,
  ProfileOpenUrlInput,
  ProfileOpenUrlResult,
  Result,
  ProxyCredential,
  ProxyCredentialInput,
  ProxyCheckMode,
  ProxyHealth,
  ProxyResourceRoute,
  ProfileBatchPlatformUpdate,
  ProfileProxyStatus,
  ProfileUpdateInput,
  RpaRun,
  RpaWorkflow,
  Uuid,
} from '@shadowedge/core';
import {
  CURRENT_FINGERPRINT_INJECTION_VERSION,
  CURRENT_FINGERPRINT_PORTRAIT_VERSION,
  CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
  FREE_CUSTOM_PROFILE_LIMIT,
  compatUpstreamSelection,
  DIRECT_PROXY_ID,
  getBackupUpstreamIds,
  getProfileUpstreamIds,
  LOCAL_BACKUP_PROXY_ID,
  normalizeUpstreamIds,
  STARTUP_IP_CHECK_URL,
  selectedUpstreamIds,
  err,
  ok,
  ShadowEdgeError,
  isShadowEdgeError,
  toErrorPayload,
} from '@shadowedge/core';
import {
  auditFingerprint,
  CURRENT_CATALOG_VERSION,
  deriveGeoOverrides,
  generateFingerprint,
} from '@shadowedge/fingerprint';
import {
  applyMacDockProfileAppearance,
  BrowserKernel,
  ChromiumCdpDriver,
  type ResolvedUpstreamProxy,
} from '@shadowedge/kernel';
import {
  ProxyHealthCache,
  ProxyManager,
  clashVergeCredential,
  resolveLocalUpstream,
  normalizeProxyTarget,
  type MihomoRouteManager,
} from '@shadowedge/proxy';
import { RpaEngine, validateGraph } from '@shadowedge/rpa';
import type { ProfileRepository } from './services/profile-repository.js';
import type { ProxyRepository } from './services/proxy-repository.js';
import { detachProxyFromProfile } from './services/proxy-deletion.js';
import type { AuditLog, SessionRepository } from './services/local-records.js';
import type { KernelRuntimeService } from './services/kernel-runtime.js';
import type { KernelDistributionService } from './services/kernel-distribution.js';
import type { KernelUpdateService } from './services/kernel-update-service.js';
import type { AccountRepository } from './services/account-repository.js';
import type { RpaRepository } from './services/rpa-repository.js';
import type { StorageStateRepository } from './services/storage-state-repository.js';
import { exportProfileBackup, importProfileBackup } from './services/profile-backup.js';
import { buildProfileInventoryCsv } from './services/profile-inventory-export.js';
import { autofillAccount } from './services/account-autofill.js';
import {
  clearContextSiteData,
  normalizeCookieDomain,
  normalizeHttpOrigin,
  openProfileUrl,
  pruneStorageStateForSite,
} from './services/site-session-helper.js';
import { PasskeyManager } from './services/passkey-manager.js';
import { runLaunchGate } from './services/launch-gate.js';
import type { GroupRepository } from './services/group-repository.js';
import { deleteProfileWithDirectory, managedProfilePath, removeProfileDirectory } from './services/profile-directory.js';
import {
  assertManagedProfileDir,
  buildEmptyCookieState,
  clearProfileCacheDirectories,
  clearProfileLocalCookieFiles,
  replaceStorageCookies,
  resolveCloneName,
  serializeProfileCookies,
} from './services/profile-maintenance.js';
import {
  mergeProfileTags, normalizeCreateInput, normalizePlatformTag, normalizeStartupUrls, normalizeTags,
  normalizeUpdateInput,
} from './services/profile-input.js';
import { checkPlatformRegion, findPlatformSite, listPlatformPolicyCatalog } from './services/platform-policies.js';
import { captureStorageState, openStartupPages, resolveStartupUrls, restoreOrCheckpointState, restoreSessionStorage, storageStateFailure, trackOpenTabs, trackSessionCookies } from './services/profile-state.js';
import { captureProfileHistory, restoreProfileHistory } from './services/profile-history.js';
import {
  injectTeamBookmarks,
  mergeStorageCookies,
  normalizeImportedCookies,
  prepareSecurityGuardExtension,
  redactDiagnosticText,
  type RuntimeSecurityPolicy,
} from './services/runtime-policy-injector.js';
import { readDownloadHistory } from './services/download-history.js';
import { commitKernelUpgrade, prepareKernelUpgrade } from './services/kernel-upgrade.js';
import { RpaRecorder } from './services/rpa-recorder.js';
import { RpaScheduler } from './services/rpa-scheduler.js';
import { ProxyRecoveryMonitor } from './services/proxy-recovery.js';
import type { AuthClient } from './services/auth-client.js';
import type { PersonalSyncService as DesktopPersonalSyncService } from './services/personal-sync.js';
import type { ProfileStateSyncService } from './services/profile-state-sync.js';
import type { ConfigurationTransfer } from './services/configuration-transfer.js';
import type { ShadowEdgeDb } from './services/db.js';
import { SecureJsonStore } from './services/secure-store.js';
import { LankunAgentService } from './services/lankun-agent/agent-service.js';
import { ensureProfileRunning } from './services/profile-runtime.js';
import { isRpaGraph, toRunView } from './services/lankun-agent/protocol.js';
import {
  createWorkspaceBackup,
  openWorkspaceBackup,
  restoreWorkspaceBackup,
  workspaceBackupMetadata,
  type OpenedWorkspaceBackup,
  type WorkspaceBackupDeps,
} from './services/workspace-backup.js';

export interface HandlerDeps {
  logger: Logger;
  emit: <E extends IpcEventName>(event: E, payload: IpcEvents[E]) => void;
  profileRepo: ProfileRepository;
  groupRepo: GroupRepository;
  proxyRepo: ProxyRepository;
  accountRepo: AccountRepository;
  rpaRepo: RpaRepository;
  storageStateRepo: StorageStateRepository;
  audit: AuditLog;
  sessions: SessionRepository;
  kernelRuntime: KernelRuntimeService;
  kernelDistribution?: KernelDistributionService;
  kernelUpdate?: KernelUpdateService;
  /** 打包版以内置版本为默认值；导入失败时返回 undefined，避免错误回填历史环境。 */
  defaultKernelVersion?: () => string | undefined;
  selectKernelPackage?: () => Promise<string | undefined>;
  /** 测试可注入确定性内核；生产缺省创建真实 Chromium 驱动。 */
  kernel?: BrowserKernel;
  /** Clash Verge 独立节点路由；仅在用户选择该提供方时才读取本机订阅。 */
  mihomoRoutes?: Pick<MihomoRouteManager, 'acquire' | 'listNodes'>;
  /** 测试注入本地检查页；生产固定使用 Core 定义的出口 IP 检查地址。 */
  ipCheckUrl?: string;
  /** 测试注入确定性的链路探测；生产始终使用真实代理健康检查。 */
  probeProxyHealth?: (
    proxyId: Uuid, forceRefresh: boolean, upstreamSelection?: Uuid | Uuid[], mode?: ProxyCheckMode,
  ) => Promise<ProxyHealth>;
  /** 生产环境传 userData/rpa；测试缺省使用仓库已忽略的 data/rpa。 */
  rpaArtifactsDir?: string;
  /** 生产传 app.getPath('userData')；助手配置、Token 保险库和 WAL 均落在此目录。 */
  dataDir?: string;
  /** 生产在 IPC 注册完成后启动已启用的助手；测试可延迟或注入手动生命周期。 */
  onLankunAgent?: (agent: LankunAgentService) => void;
  /** 所有浏览器目录的唯一托管根；生产传 userData/profiles。 */
  profilesDir?: string;
  /** 生产由 Electron shell 打开；测试注入 spy，渲染层不接触本地路径。 */
  openArtifact?: (path: string) => Promise<void>;
  /** 日常下载统一保存到系统下载目录下的独立子目录。 */
  downloadsDir?: string;
  /** 云端启动包临时代理回退解析（LocalBridge 启动云端店铺时由主进程提供）。 */
  resolveExternalProxy?: (
    profileId: Uuid,
    proxyId: Uuid,
    upstreamSelection?: Uuid | Uuid[],
  ) => ResolvedUpstreamProxy | undefined;
  /** 云端启动实例手动关窗或异常退出时通知 LocalBridge 释放租约。 */
  onExternalProfileExit?: (profileId: Uuid) => void;
  /** 将内核代理路由变更同步转发给 LocalBridge。 */
  onExternalProxyStatus?: (status: ProfileProxyStatus) => void;
  /** 供内置 Lankun Agent 复用 LocalBridge 的站点清理、打开登录页、聚焦与零明文代填能力。 */
  clearExternalSiteData?: (input: ProfileClearSiteDataInput) => Promise<ProfileClearSiteDataResult>;
  openExternalUrl?: (input: ProfileOpenUrlInput) => Promise<ProfileOpenUrlResult>;
  focusExternalProfile?: (profileId: Uuid) => Promise<void>;
  autofillExternalProfile?: (input: {
    profileId: Uuid;
    submit?: boolean;
    targetOrigin?: string;
    allowedDomains?: string[];
  }) => Promise<{ accountFound: boolean; result?: AccountAutofillResult }>;
  /** 在 Finder/资源管理器中选中具体下载文件；路径由主进程从 History 读取。 */
  revealDownload?: (filePath: string) => Promise<void> | void;
  /** 打开下载目录；测试注入 spy，避免真的弹出系统文件管理器。 */
  openDownloadsFolder?: (directory: string) => Promise<void> | void;
  saveProfileBackup?: (fileName: string, contents: string) => Promise<string | undefined>;
  saveProfileInventory?: (fileName: string, contents: string) => Promise<string | undefined>;
  readProfileBackup?: () => Promise<string | undefined>;
  /** 生产环境接管定时器生命周期；单元测试可手动 tick，避免后台访问已关闭数据库。 */
  onRpaScheduler?: (scheduler: RpaScheduler) => void;
  /** 生产接管主代理恢复探测的定时器；它不拥有浏览器路由。 */
  onProxyRecovery?: (monitor: ProxyRecoveryMonitor) => void;
  authClient?: AuthClient;
  personalSync?: DesktopPersonalSyncService;
  profileStateSync?: ProfileStateSyncService;
  /** 全工作区备份复用配置迁移；生产与备份测试显式注入。 */
  configurationTransfer?: ConfigurationTransfer;
  db?: ShadowEdgeDb;
}

/** 主进程 IPC 处理器集合。类型与 IpcApi 严格对齐，新增通道会立即产生编译错误。 */
export type Handlers = {
  [C in keyof IpcApi]: (input: Parameters<IpcApi[C]>[0]) => Promise<Awaited<ReturnType<IpcApi[C]>>>;
};

async function settleSequential<Input, Output>(
  items: Input[],
  operation: (item: Input) => Promise<Output>,
): Promise<Array<Result<Output, ErrorPayload>>> {
  const results: Array<Result<Output, ErrorPayload>> = [];
  // 串行执行避免批量启动时瞬时耗尽 16GB 开发机内存；各项独立捕获错误。
  for (const item of items) {
    try {
      results.push(ok(await operation(item)));
    } catch (error) {
      results.push(err(toErrorPayload(error)));
    }
  }
  return results;
}

async function settleConcurrent<Input, Output>(
  items: Input[],
  operation: (item: Input) => Promise<Output>,
  concurrency: number,
): Promise<Array<Result<Output, ErrorPayload>>> {
  const results: Array<Result<Output, ErrorPayload>> = [];
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      try {
        results[index] = ok(await operation(items[index]!));
      } catch (error) {
        results[index] = err(toErrorPayload(error));
      }
    }
  };
  // 每个环境内部仍串行检查主备；环境间小并发避免批量检测耗时随数量线性增长。
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

export async function resolveDesktopProxy(
  deps: HandlerDeps,
  proxyId: Uuid,
  upstreamSelection?: Uuid | Uuid[],
): Promise<ResolvedUpstreamProxy> {
  const upstreamIds = typeof upstreamSelection === 'string'
    ? normalizeUpstreamIds([upstreamSelection])
    : normalizeUpstreamIds(upstreamSelection);
  if (upstreamIds.includes(proxyId)) {
    throw new ShadowEdgeError('E_PROXY_INVALID', '前置代理不能与出口代理相同');
  }
  const releases: Array<() => Promise<void>> = [];
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    let firstError: unknown;
    // 双跳可能分别持有出口和前置的 Mihomo 租约，按相反顺序成对回收。
    for (const dispose of releases.reverse()) {
      try { await dispose(); } catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  };
  try {
    let clashExit = false;
    const resolveEndpoint = async (id: Uuid): Promise<ResolvedUpstreamProxy> => {
      if (id === LOCAL_BACKUP_PROXY_ID) {
        // 内置本地代理不是代理库凭据；主备入口共用同一套自动发现与显式前置链路。
        return { ...resolveLocalUpstream(), label: '本地代理' };
      }
      const credential = deps.proxyRepo.get(id);
      if (!credential) throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `代理 ${id} 不存在`);
      if (credential.provider === 'clash-verge') {
        if (!credential.externalRef) {
          throw new ShadowEdgeError('E_PROXY_INVALID', 'Clash Verge 节点引用缺失，请重新选择节点');
        }
        if (!deps.mihomoRoutes) {
          throw new ShadowEdgeError('E_PROXY_PROVIDER_UNAVAILABLE', 'Clash Verge 路由服务未启用', { retryable: true });
        }
        const lease = await deps.mihomoRoutes.acquire(credential.externalRef);
        releases.push(lease.release);
        return { ...lease.endpoint, label: credential.label };
      }
      return {
        protocol: credential.protocol === 'socks5' ? 'socks5' : 'http',
        host: credential.host,
        port: credential.port,
        label: credential.label,
        username: credential.username,
        password: deps.proxyRepo.reveal(id),
      };
    };
    const endpoint = await resolveEndpoint(proxyId);
    clashExit = proxyId !== LOCAL_BACKUP_PROXY_ID &&
      deps.proxyRepo.get(proxyId)?.provider === 'clash-verge';
    const upstreams: ResolvedUpstreamProxy['upstreams'] = [];
    for (const upstreamId of upstreamIds) {
      const resolvedHop = await resolveEndpoint(upstreamId);
      const { label: _upstreamLabel, release: _upstreamRelease, ...hop } = resolvedHop;
      upstreams.push(hop);
    }
    return {
      ...endpoint,
      // 旧字段表示“最靠近出口的前一跳”；单前置时与 upstreams[0] 相同。
      upstream: upstreams.at(-1),
      upstreams: upstreams.length > 0 ? upstreams : undefined,
      fallbackUpstream: upstreams.length === 0 && proxyId !== LOCAL_BACKUP_PROXY_ID && !clashExit
        ? resolveLocalUpstream() : undefined,
      release: releases.length > 0 ? release : undefined,
    };
  } catch (error) {
    // 第二跳解析失败时，第一跳已经获取的独立线路也不能泄漏。
    await release().catch(() => undefined);
    throw error;
  }
}

export function createDesktopKernel(
  deps: HandlerDeps,
  resolveProxyExit?: (
    proxyId: Uuid, forceRefresh?: boolean, upstreamSelection?: Uuid | Uuid[],
  ) => Promise<ProxyHealth>,
  onBrowserExit?: (profileId: Uuid) => void,
): BrowserKernel {
  return new BrowserKernel({
    downloadsDir: deps.downloadsDir,
    resolveProxyExit,
    resolveProxyResourceRoutes: (profileId) => deps.profileRepo.listProxyResourceRoutes(profileId),
    onProxyResourceRouteLearned: (route) => {
      deps.profileRepo.saveProxyResourceRoute(route);
      deps.audit.record('profile:learnProxyResourceRoute', 'profile', route.profileId);
    },
    onProxyStatus: (status) => {
      deps.emit('proxy:routeChanged', status);
      deps.onExternalProxyStatus?.(status);
    },
    drivers: [new ChromiumCdpDriver(deps.kernelRuntime.driverOptions())],
    onExit: ({ profileId, ...exit }) => {
      onBrowserExit?.(profileId);
      deps.onExternalProfileExit?.(profileId);
      const profile = deps.profileRepo.get(profileId);
      if (!profile) return;
      deps.profileRepo.save({ ...profile, status: 'idle' });
      deps.sessions.end(profileId);
      deps.audit.record('profile:exit', 'profile', profileId, exit);
      deps.emit('profile:status', { profileId, status: 'idle' });
    },
    resolveProxy: async (profileId, proxyId, upstreamId) => {
      const external = deps.resolveExternalProxy?.(profileId, proxyId, upstreamId);
      if (external) return external;
      return resolveDesktopProxy(deps, proxyId, upstreamId);
    },
  });
}

function normalizeBatchPlatformUpdate(value: unknown): ProfileBatchPlatformUpdate | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || !('action' in value)) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '平台批量修改参数无效');
  }
  switch (value.action) {
    case 'clear':
    case 'detachSite':
      return { action: value.action };
    case 'setTag': {
      if (!('platformTag' in value) || typeof value.platformTag !== 'string') {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '平台标识无效');
      }
      const platformTag = normalizePlatformTag(value.platformTag);
      if (!platformTag) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '自定义平台标识不能为空');
      }
      return { action: 'setTag', platformTag };
    }
    case 'setSite':
      if (!('siteId' in value) || typeof value.siteId !== 'string' || !value.siteId) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '平台站点无效');
      }
      return { action: 'setSite', siteId: value.siteId };
    default:
      throw new ShadowEdgeError('E_PROFILE_INVALID', '未知的平台批量修改方式');
  }
}

export function createHandlers(deps: HandlerDeps): Handlers {
  const passkeys = new PasskeyManager(deps.accountRepo.passkeys, {
    onRegistered: (info) => deps.audit.record('passkey:register', 'account', info.accountId, {
      profileId: info.profileId,
      rpId: info.rpId,
    }),
    onAsserted: (info) => deps.audit.record('passkey:assert', 'account', info.accountId, {
      profileId: info.profileId,
      rpId: info.rpId,
      signCount: info.signCount,
    }),
    onError: (error) => deps.logger.warn('Passkey 浏览器事件处理失败', { error: String(error) }),
  });
  const kernel = deps.kernel ?? createDesktopKernel(
    deps,
    (proxyId, forceRefresh, upstreamIds) => getProxyHealth(proxyId, forceRefresh, upstreamIds),
    (profileId) => { void passkeys.detachProfile(profileId); },
  );
  const tabTrackers = new Map<Uuid, () => void>();
  const launchRequests = new Map<Uuid, Promise<LaunchResult>>();
  const stopTabTracking = (profileId: Uuid): void => {
    tabTrackers.get(profileId)?.();
    tabTrackers.delete(profileId);
  };
  const proxyManager = new ProxyManager();
  const profilesDir = resolve(deps.profilesDir ?? join(process.cwd(), 'data', 'profiles'));
  const artifactsRoot = resolve(deps.rpaArtifactsDir ?? join(process.cwd(), 'data', 'rpa'));
  const downloadsDir = resolve(deps.downloadsDir ?? join(process.cwd(), 'data', 'downloads'));
  const proxyRecovery = new ProxyRecoveryMonitor({
    checkPrimary: (profileId, proxyId) => {
      const profile = deps.profileRepo.get(profileId);
      return getProxyHealth(proxyId, true, profile ? getProfileUpstreamIds(profile) : []);
    },
    emitHealth: (health) => deps.emit('proxy:health', health),
    isActive: (profileId) => kernel.isActive(profileId),
  });
  kernel.subscribeProxyStatus((status) => proxyRecovery.update(status));
  deps.onProxyRecovery?.(proxyRecovery);
  const rpaRecorder = new RpaRecorder(kernel);
  const rpaEngine = new RpaEngine({
    resolveContext: (profileId) => {
      requireProfile(profileId);
      return kernel.getAutomationContext(profileId);
    },
    artifactsDir: artifactsRoot,
    withArtifactDownloads: (profileId, operation) =>
      kernel.withArtifactDownloads(profileId, operation),
    emit: (progress) => deps.emit('rpa:progress', progress),
    onRunUpdate: (run) => deps.rpaRepo.saveRun(run),
    profileUnavailable: (profileId) => {
      try {
        requireProfile(profileId);
      } catch {
        return '环境不存在或不属于当前工作区';
      }
      return rpaRecorder.isRecording(profileId)
        ? `环境 ${profileId} 正在录制，请先停止录制`
        : undefined;
    },
  });
  const rpaScheduler = new RpaScheduler({
    repository: deps.rpaRepo,
    runAndWait: async (workflow, profileIds, inputs) => {
      const authorizedWorkflow = requireWorkflow(workflow.id);
      const settled: Awaited<ReturnType<RpaEngine['wait']>>[] = [];
      // 定时任务逐环境串行，避免无人值守时同时推高多个 Chromium 的内存。
      for (const profileId of profileIds) {
        let launchedBySchedule = false;
        try {
          const run = (await rpaEngine.run(
            authorizedWorkflow,
            [profileId],
            inputs,
            async (id) => {
              launchedBySchedule = await ensureProfileRunning({
                profileId: id,
                isActive: (activeId) => kernel.isActive(activeId),
                launch: handlers['profile:launch'],
              });
            },
          ))[0]!;
          settled.push(run.status === 'queued' || run.status === 'running'
            ? await rpaEngine.wait(run.id)
            : run);
        } finally {
          if (launchedBySchedule) await handlers['profile:close'](profileId);
        }
      }
      return settled;
    },
    onRun: (schedule, runs) => {
      deps.audit.record('rpa:schedule:run', 'rpa', schedule.workflowId, {
        runs: runs.length,
        succeeded: runs.filter((run) => run.status === 'succeeded').length,
      });
    },
  });
  const lankunAgent = new LankunAgentService({
    dataDir: deps.dataDir ?? join(process.cwd(), 'data'),
    tokenStore: new SecureJsonStore(deps.dataDir ?? join(process.cwd(), 'data'), 'lankun-agent'),
    logger: deps.logger,
    emitStatus: (status) => deps.emit('lankunAgent:statusChanged', status),
    runtime: {
      listProfiles: async () => (await handlers['profile:list'](undefined)).map((profile) => {
        return {
          id: profile.id,
          name: profile.name,
          platformTag: profile.platformTag,
          platformSiteId: profile.platformSiteId,
          lankunProfileId: profile.lankunProfileId,
          shopId: profile.tiktokShopId ?? profile.shopId,
          region: profile.shopRegion ?? profile.region,
        };
      }),
      startWorkflow: async ({ graph, inputsSchema, profileId, inputs }) => {
        if (!isRpaGraph(graph)) {
          throw new ShadowEdgeError('E_RPA_INVALID_GRAPH', '云端 workflow 图结构无效');
        }
        // 每次执行都新建定义会迅速堆满 RPA 列表；云端快照变化时更新同一条托管流程。
        const managedName = 'Lankun 自动发布（云端快照）';
        const existing = (await handlers['rpa:list'](undefined))
          .find((item) => item.name === managedName);
        const unchanged = existing &&
          JSON.stringify(existing.graph) === JSON.stringify(graph) &&
          JSON.stringify(existing.inputsSchema ?? null) === JSON.stringify(inputsSchema ?? null);
        const workflow = unchanged ? existing : await handlers['rpa:save']({
          id: existing?.id,
          name: managedName,
          graph,
          inputsSchema,
        });
        const runs = await runRpaWorkflow(workflow, [profileId], inputs, async (id) => {
          await ensureProfileRunning({
            profileId: id,
            isActive: (activeId) => kernel.isActive(activeId),
            launch: handlers['profile:launch'],
          });
        });
        if (!runs[0]) throw new ShadowEdgeError('E_RPA_RUN_NOT_FOUND', 'JUNJIE 未创建运行记录');
        return toRunView(runs[0]);
      },
      getRun: async (runId) => {
        try {
          return toRunView(await handlers['rpa:get'](runId));
        } catch (error) {
          if (error instanceof ShadowEdgeError && error.code === 'E_RPA_RUN_NOT_FOUND') {
            return undefined;
          }
          throw error;
        }
      },
      cancelRun: async (runId) => {
        await handlers['rpa:cancel'](runId);
      },
      clearSiteData: (input) =>
        deps.clearExternalSiteData
          ? deps.clearExternalSiteData(input)
          : handlers['profile:clearSiteData'](input),
      openUrl: (input) =>
        deps.openExternalUrl
          ? deps.openExternalUrl(input)
          : handlers['profile:openUrl'](input),
      focusProfile: async (profileId) => {
        if (deps.focusExternalProfile) {
          await deps.focusExternalProfile(profileId);
          return;
        }
        if (kernel.isActive(profileId) && kernel.supportsAutomationContext(profileId)) {
          const pages = kernel.getAutomationContext(profileId).pages();
          await pages[pages.length - 1]?.bringToFront().catch(() => undefined);
        }
      },
      autofillProfile: deps.autofillExternalProfile
        ? (input) => deps.autofillExternalProfile!(input)
        : undefined,
    },
  });
  // 健康检查缓存：住宅/双跳代理探测可达 30s+，建环境与预览不应每次重探
  const HEALTH_CACHE_TTL_MS = 5 * 60 * 1000;
  const healthCache = new ProxyHealthCache(HEALTH_CACHE_TTL_MS);

  const getProxyHealth = async (
    proxyId: Uuid,
    forceRefresh = false,
    upstreamSelection?: Uuid | Uuid[],
    mode?: ProxyCheckMode,
  ) => {
    const upstreamIds = typeof upstreamSelection === 'string'
      ? normalizeUpstreamIds([upstreamSelection])
      : normalizeUpstreamIds(upstreamSelection);
    if (proxyId !== LOCAL_BACKUP_PROXY_ID) requireProfileProxy(proxyId);
    if (deps.probeProxyHealth) {
      return deps.probeProxyHealth(proxyId, forceRefresh, compatUpstreamSelection(upstreamIds), mode);
    }
    const load = async () => {
      const resolved = await resolveDesktopProxy(deps, proxyId, upstreamIds);
      const { upstreams, fallbackUpstream, release, ...endpoint } = resolved;
      try {
        const stored = proxyId === LOCAL_BACKUP_PROXY_ID ? undefined : deps.proxyRepo.get(proxyId);
        if (proxyId !== LOCAL_BACKUP_PROXY_ID && !stored) {
          throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `代理 ${proxyId} 不存在`);
        }
        const credential: ProxyCredential = stored ? {
          ...stored,
          protocol: endpoint.protocol,
          host: endpoint.host,
          port: endpoint.port,
          username: endpoint.username,
        } : {
          id: LOCAL_BACKUP_PROXY_ID, orgId: 'local', label: '本地代理',
          protocol: endpoint.protocol, host: endpoint.host, port: endpoint.port,
          username: endpoint.username, tags: [],
        };
        const options = upstreams && upstreams.length > 1
          ? { upstreams, fallbackUpstream }
          : { upstream: upstreams?.[0], fallbackUpstream };
        return await proxyManager.check(credential, endpoint.password, {
          ...options,
          ...(mode === 'latency' ? { latencyOnly: true, timeoutMs: 5000 } : {}),
        });
      } finally {
        await release?.();
      }
    };
    // 延迟结果不含出口画像，不能写入完整健康缓存，也不能覆盖列表中的完整检测状态。
    if (mode === 'latency') return load();
    return healthCache.get(proxyId, load, forceRefresh, upstreamIds);
  };

  /** 用户主动检测需要看到“不可用”结果；启动闸门等内部调用仍接收异常。 */
  const checkSavedProxy = async (
    proxyId: Uuid,
    upstreamSelection?: Uuid | Uuid[],
    mode?: ProxyCheckMode,
  ): Promise<ProxyHealth> => {
    const started = Date.now();
    try {
      return await getProxyHealth(proxyId, true, upstreamSelection, mode);
    } catch (error) {
      if (isShadowEdgeError(error) && error.code === 'E_PROXY_UNREACHABLE') {
        return {
          proxyId,
          checkedAt: new Date().toISOString(),
          reachable: false,
          latencyMs: Date.now() - started,
          error: error.message,
        };
      }
      throw error;
    }
  };

  /** T9：显式 overrides 优先，缺省时由代理出口地理补齐时区/语言/坐标。 */
  const geoFollowOverrides = async (
    proxyId: Uuid | undefined,
    overrides: Partial<FingerprintProfile> | undefined,
    timeoutMs?: number,
    upstreamIds?: Uuid[],
  ) => {
    if (!proxyId) return overrides;
    let timer: NodeJS.Timeout | undefined;
    const request = getProxyHealth(proxyId, false, upstreamIds);
    const health = await (timeoutMs === undefined ? request : Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ShadowEdgeError(
          'E_PROXY_UNREACHABLE', '编辑时地理探测超时，配置已保存，启动前将完整复检', { retryable: true },
        )), timeoutMs);
      }),
    ])).finally(() => clearTimeout(timer));
    if (!health.geo) return overrides;
    return { ...deriveGeoOverrides(health.geo), ...overrides };
  };

  /** 新建与预览不能因为所选本机代理暂不可用而阻断；启动闸门仍会强制复核。 */
  const geoFollowForPreviewOrCreate = async (
    proxyId: Uuid | undefined,
    overrides: Partial<FingerprintProfile> | undefined,
    upstreamIds?: Uuid[],
  ) => {
    try {
      return await geoFollowOverrides(proxyId, overrides, 3000, upstreamIds);
    } catch (error) {
      if (error instanceof ShadowEdgeError && error.code === 'E_PROXY_UNREACHABLE') {
        return overrides;
      }
      throw error;
    }
  };

  const requireProfile = (id: Uuid): BrowserProfile => {
    const profile = deps.profileRepo.get(id);
    if (!profile) throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', `环境 ${id} 不存在`);
    return profile;
  };

  const assertCustomProfileQuota = (additionalCount = 1): void => {
    const activeCustomCount = deps.profileRepo.countActiveCustomProfiles();
    if (activeCustomCount + additionalCount > FREE_CUSTOM_PROFILE_LIMIT) {
      throw new ShadowEdgeError(
        'E_CUSTOM_PROFILE_LIMIT_REACHED',
        `免费版最多支持 ${FREE_CUSTOM_PROFILE_LIMIT} 个自定义环境（当前已用 ${activeCustomCount}/${FREE_CUSTOM_PROFILE_LIMIT}），请购买托管设备（不占额度）或清理闲置自定义环境`,
        { details: { activeCustomCount, limit: FREE_CUSTOM_PROFILE_LIMIT } },
      );
    }
  };

  const requireProfileProxy = (id: Uuid): void => {
    if (id === LOCAL_BACKUP_PROXY_ID) return;
    if (!deps.proxyRepo.get(id)) throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `代理 ${id} 不存在`);
  };

  const requireProfileRoute = (
    exitId: Uuid | undefined,
    upstreamSelection: Uuid | Uuid[] | undefined,
    label: string,
  ): Uuid[] => {
    const upstreamIds = typeof upstreamSelection === 'string'
      ? normalizeUpstreamIds([upstreamSelection])
      : normalizeUpstreamIds(upstreamSelection);
    if (!exitId && upstreamIds.length > 0) {
      throw new ShadowEdgeError('E_PROXY_INVALID', `${label}未配置出口，不能保留前置代理`);
    }
    if (exitId && upstreamIds.includes(exitId)) {
      throw new ShadowEdgeError('E_PROXY_INVALID', `${label}前置链不能包含出口代理本身`);
    }
    if (exitId) requireProfileProxy(exitId);
    for (const upstreamId of upstreamIds) {
      if (upstreamId === exitId) {
        throw new ShadowEdgeError('E_PROXY_INVALID', `${label}前置代理不能与出口代理相同`);
      }
      if (upstreamId !== LOCAL_BACKUP_PROXY_ID && !deps.proxyRepo.get(upstreamId)) {
        throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `${label}前置代理 ${upstreamId} 不存在`);
      }
    }
    return upstreamIds;
  };

  const validateProxy = (input: ProxyCredentialInput): void => {
    const clash = input.provider === 'clash-verge';
    if ((input.provider !== undefined && input.provider !== 'manual' && !clash) ||
      (!clash && input.externalRef !== undefined)) {
      throw new ShadowEdgeError('E_PROXY_INVALID', '代理提供方或外部节点引用无效');
    }
    if (!input.id || input.id === LOCAL_BACKUP_PROXY_ID || input.id === DIRECT_PROXY_ID ||
      !input.label.trim() || input.label.length > 120 ||
      !input.host.trim() || /\s/.test(input.host) || !Number.isInteger(input.port) ||
      (clash
        ? input.protocol !== 'http' || input.host !== '127.0.0.1' || input.port !== 0 ||
          !input.externalRef?.trim() || input.externalRef.length > 512 || Boolean(input.upstreamId) ||
          Boolean(input.username || input.secretRef || input.stickySession) || input.password !== undefined
        : input.port < 1 || input.port > 65535 || (input.protocol !== 'http' && input.protocol !== 'socks5'))) {
      throw new ShadowEdgeError('E_PROXY_INVALID', clash
        ? 'Clash Verge 节点引用无效，且不能再叠加上游代理链'
        : '代理名称、协议、主机或端口无效');
    }
    if (input.upstreamId) {
      throw new ShadowEdgeError('E_PROXY_INVALID', '前置代理请在环境中配置，不能绑定到代理节点');
    }
  };

  const requireGroup = (id: Uuid | undefined): void => {
    if (id && !deps.groupRepo.get(id)) {
      throw new ShadowEdgeError('E_PROFILE_GROUP_NOT_FOUND', `环境分组 ${id} 不存在`);
    }
  };

  const requireAccount = (id: Uuid): AccountCredential => {
    const account = deps.accountRepo.get(id);
    if (!account) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在或已移入回收站');
    requireProfile(account.profileId);
    return account;
  };

  const requireWorkflow = (id: Uuid): RpaWorkflow => {
    const workflow = deps.rpaRepo.getWorkflow(id);
    if (!workflow) throw new ShadowEdgeError('E_RPA_WORKFLOW_NOT_FOUND', `RPA 工作流 ${id} 不存在`);
    return workflow;
  };

  const runRpaWorkflow = async (
    workflow: RpaWorkflow,
    profileIds: Uuid[],
    inputs?: unknown,
    prepareProfile?: (profileId: Uuid) => Promise<void>,
  ): Promise<RpaRun[]> => {
    for (const profileId of profileIds) requireProfile(profileId);
    const runs = await rpaEngine.run(workflow, profileIds, inputs, prepareProfile);
    for (const run of runs) {
      deps.audit.record('rpa:run', 'rpa', run.id, {
        workflowId: workflow.id,
        profileId: run.profileId,
      });
    }
    return runs;
  };

  const requireRun = (id: Uuid): RpaRun => {
    const run = deps.rpaRepo.getRun(id);
    if (!run) throw new ShadowEdgeError('E_RPA_RUN_NOT_FOUND', `RPA 运行 ${id} 不存在`);
    return run;
  };

  const requireKernelDistribution = (): KernelDistributionService => {
    if (!deps.kernelDistribution) {
      throw new ShadowEdgeError('E_INTERNAL', '当前环境未配置内核分发服务');
    }
    return deps.kernelDistribution;
  };
  const requireKernelUpdate = (): KernelUpdateService => {
    if (!deps.kernelUpdate) {
      throw new ShadowEdgeError('E_KERNEL_UPDATE_UNAVAILABLE', '内核在线更新服务尚未配置');
    }
    return deps.kernelUpdate;
  };

  const requireNoActiveProfiles = async (): Promise<void> => {
    if ((await kernel.listActive()).length > 0) {
      throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境，再切换内核版本');
    }
  };

  const defaultKernelVersion = () => deps.defaultKernelVersion
    ? deps.defaultKernelVersion()
    : deps.kernelRuntime.getStatus().source === 'installed'
      ? deps.kernelDistribution?.getStatus().activeVersion
      : undefined;
  const backupDeps = () => ({
    profileRepo: deps.profileRepo,
    proxyRepo: deps.proxyRepo,
    storageStateRepo: deps.storageStateRepo,
    accountRepo: deps.accountRepo,
    rpaRepo: deps.rpaRepo,
    kernel,
    profilesDir,
    defaultKernelVersion: defaultKernelVersion(),
  });
  const workspaceBackupDeps = (): WorkspaceBackupDeps => {
    if (!deps.configurationTransfer || !deps.db) {
      throw new ShadowEdgeError('E_INTERNAL', '当前环境未启用工作区备份服务');
    }
    return {
      db: deps.db,
      transfer: deps.configurationTransfer,
      profileRepo: deps.profileRepo,
      storageStateRepo: deps.storageStateRepo,
      kernel,
      profilesDir,
      hasPendingLaunches: () => launchRequests.size > 0,
    };
  };
  const workspacePreviews = new Map<string, { backup: OpenedWorkspaceBackup; expiresAt: number }>();
  const pruneWorkspacePreviews = (): void => {
    const now = Date.now();
    for (const [ticket, preview] of workspacePreviews) {
      if (preview.expiresAt <= now) workspacePreviews.delete(ticket);
    }
    while (workspacePreviews.size > 4) {
      const oldest = workspacePreviews.keys().next().value;
      if (oldest) workspacePreviews.delete(oldest);
      else break;
    }
  };

  // 测试未注入身份服务时明确失败；生产由 main 注入真实客户端。
  const identityServiceUnavailable = (): never => {
    throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '用户认证与配置绑定服务尚未启用', {
      retryable: true,
    });
  };
  const authClient = (): AuthClient => deps.authClient ?? identityServiceUnavailable();

  const updateProfile = async (
    id: Uuid,
    patch: ProfileUpdateInput,
    options: {
      followProxyGeo?: boolean;
      preserveSiteSelection?: boolean;
      platformChange?: ProfileBatchPlatformUpdate;
    } = {},
  ): Promise<BrowserProfile> => {
    const profile = requireProfile(id);
    const normalized = normalizeUpdateInput(patch);
    requireGroup(normalized.groupId ?? undefined);
    const nextPrimaryProxyId = Object.prototype.hasOwnProperty.call(normalized, 'proxyId')
      ? normalized.proxyId : profile.proxyId;
    const nextBackupProxyId = Object.prototype.hasOwnProperty.call(normalized, 'backupProxyId')
      ? normalized.backupProxyId : profile.backupProxyId;
    // 旧客户端只提交 proxyId=direct；清掉出口时必须沿用“同时清除前置”的语义。
    const primaryUpstreamIds = nextPrimaryProxyId
      ? requireProfileRoute(
        nextPrimaryProxyId,
        normalized.proxyUpstreamIds ?? getProfileUpstreamIds(profile),
        '主线路',
      )
      : [];
    const backupUpstreamIds = nextBackupProxyId
      ? requireProfileRoute(
        nextBackupProxyId,
        normalized.backupProxyUpstreamIds ?? getBackupUpstreamIds(profile),
        '备用线路',
      )
      : [];
    const {
      fingerprintOverrides,
      managedDevice: patchManagedDevice,
      lankunProfileId: patchLankunProfileId,
      tiktokShopId: patchTiktokShopId,
      shopId: patchShopId,
      shopRegion: patchShopRegion,
      region: patchRegion,
      ...profilePatch
    } = normalized;
    const hasLankunProfilePatch = Object.prototype.hasOwnProperty.call(normalized, 'lankunProfileId');
    const hasShopPatch = Object.prototype.hasOwnProperty.call(normalized, 'tiktokShopId') ||
      Object.prototype.hasOwnProperty.call(normalized, 'shopId');
    const hasRegionPatch = Object.prototype.hasOwnProperty.call(normalized, 'shopRegion') ||
      Object.prototype.hasOwnProperty.call(normalized, 'region');
    const nextLankunProfileId = hasLankunProfilePatch
      ? patchLankunProfileId ?? undefined : profile.lankunProfileId;
    const nextShopId = hasShopPatch
      ? patchTiktokShopId ?? patchShopId ?? undefined
      : profile.tiktokShopId ?? profile.shopId;
    const nextShopRegion = hasRegionPatch
      ? patchShopRegion ?? patchRegion ?? undefined
      : profile.shopRegion ?? profile.region;
    let fingerprint = profile.fingerprint;
    if (options.followProxyGeo !== false && !profile.lastUsedAt && normalized.proxyId) {
      try {
        fingerprint = {
          ...profile.fingerprint,
          ...await geoFollowOverrides(normalized.proxyId, undefined, 3000, primaryUpstreamIds),
        };
      } catch (error) {
        // 配置允许离线保存；启动闸门仍会强制验证代理，不能把编辑变成 96 秒网络等待。
        if (!(error instanceof ShadowEdgeError) || error.code !== 'E_PROXY_UNREACHABLE') throw error;
      }
    }
    if (fingerprintOverrides) {
      fingerprint = { ...fingerprint, ...fingerprintOverrides };
      const audit = auditFingerprint(fingerprint);
      if (!audit.consistent) {
        throw new ShadowEdgeError(
          'E_FINGERPRINT_INCONSISTENT',
          `指纹环境设置未通过一致性检查：${audit.issues.join('；')}`,
          { details: { issues: audit.issues } },
        );
      }
    }
    const platformChange = options.platformChange;
    const selectedSite = platformChange?.action === 'setSite'
      ? findPlatformSite(platformChange.siteId)
      : undefined;
    let nextPlatformTag: string | undefined;
    if (platformChange?.action === 'clear') nextPlatformTag = undefined;
    else if (platformChange?.action === 'detachSite') nextPlatformTag = profile.platformTag;
    else if (platformChange?.action === 'setTag') {
      nextPlatformTag = normalizePlatformTag(platformChange.platformTag);
      if (!nextPlatformTag) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '自定义平台标识不能为空');
      }
    } else if (selectedSite) nextPlatformTag = selectedSite.platformTag;

    // 普通编辑会脱离一键站点策略；仅追加自定义启动页时保留仍完整的站点首页。
    // 批量平台操作是用户显式重选，优先于启动页替换产生的默认解绑。
    const hasPlatformTagChange = Object.prototype.hasOwnProperty.call(normalized, 'platformTag');
    const detachesSite = platformChange === undefined &&
      (hasPlatformTagChange || normalized.startupUrls !== undefined) &&
      !(options.preserveSiteSelection === true && !hasPlatformTagChange);
    const nextProvisioningMode = normalized.provisioningMode ?? profile.provisioningMode ?? 'custom';
    if ((profile.provisioningMode ?? 'custom') === 'managed' && nextProvisioningMode === 'custom') {
      assertCustomProfileQuota(1);
    }
    const nextManagedDevice = nextProvisioningMode === 'custom'
      ? undefined
      : Object.prototype.hasOwnProperty.call(normalized, 'managedDevice')
        ? patchManagedDevice ?? undefined
        : profile.managedDevice;
    const updated: BrowserProfile = {
      ...profile,
      ...profilePatch,
      provisioningMode: nextProvisioningMode,
      managedDevice: nextManagedDevice,
      platformTag: platformChange
        ? nextPlatformTag
        : hasPlatformTagChange ? normalized.platformTag ?? undefined : profile.platformTag,
      lankunProfileId: nextLankunProfileId,
      tiktokShopId: nextShopId,
      shopId: nextShopId,
      shopRegion: nextShopRegion,
      region: nextShopRegion,
      groupId: normalized.groupId === null ? undefined : normalized.groupId ?? profile.groupId,
      fingerprint,
      platformSiteId: platformChange ? selectedSite?.id : detachesSite ? undefined : profile.platformSiteId,
      platformPolicyVersion: platformChange
        ? selectedSite ? CURRENT_PLATFORM_POLICY_CATALOG_VERSION : undefined
        : detachesSite ? undefined : profile.platformPolicyVersion,
      proxyFailover: (Object.prototype.hasOwnProperty.call(normalized, 'backupProxyId')
        ? normalized.backupProxyId : profile.backupProxyId)
        ? { enabled: normalized.proxyFailover?.enabled ?? profile.proxyFailover?.enabled ?? true }
        : undefined,
      id,
      updatedAt: new Date().toISOString(),
    };
    updated.proxyUpstreamIds = updated.proxyId ? primaryUpstreamIds : [];
    updated.proxyUpstreamId = updated.proxyId ? primaryUpstreamIds.at(-1) : undefined;
    updated.backupProxyUpstreamIds = updated.backupProxyId ? backupUpstreamIds : [];
    updated.backupProxyUpstreamId = updated.backupProxyId ? backupUpstreamIds.at(-1) : undefined;
    if (updated.backupProxyId && updated.backupProxyId === updated.proxyId) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '主代理与备用代理不能相同');
    }
    deps.profileRepo.save(updated);
    if ((normalized.name !== undefined || Object.prototype.hasOwnProperty.call(normalized, 'appearance')) &&
      kernel.supportsAutomationContext(id)) {
      await applyMacDockProfileAppearance(kernel.getAutomationContext(id), updated);
    }
    deps.audit.record('profile:update', 'profile', id, {
      fields: Object.keys(normalized),
      ...(platformChange ? {
        platformAction: platformChange.action,
        ...(selectedSite ? { siteId: selectedSite.id } : {}),
      } : {}),
    });
    return updated;
  };

  const handlers: Handlers = {
    'auth:register': async (input) => deps.authClient?.register(input) ?? identityServiceUnavailable(),
    'auth:verifyEmail': async (input) => deps.authClient?.verifyEmail(input) ?? identityServiceUnavailable(),
    'auth:resendVerification': async (input) => deps.authClient?.resendVerification(input) ?? identityServiceUnavailable(),
    'auth:login': async (input) => {
      const client = deps.authClient ?? identityServiceUnavailable();
      const session = await client.login(input);
      // 登录响应不被云端同步阻塞；失败会在同步状态中显示并按退避策略自动重试。
      void deps.personalSync?.syncAfterLogin().catch((error: unknown) => {
        deps.logger.warn('登录后自动同步未完成', { error: String(error) });
      });
      return session;
    },
    'auth:logout': async () => {
      const client = deps.authClient ?? identityServiceUnavailable();
      await client.logout();
      deps.personalSync?.sessionEnded();
    },
    'auth:forgotPassword': async (input) => deps.authClient?.forgotPassword(input) ?? identityServiceUnavailable(),
    'auth:resetPassword': async (input) => deps.authClient?.resetPassword(input) ?? identityServiceUnavailable(),
    'auth:getSession': async () => {
      const client = deps.authClient ?? identityServiceUnavailable();
      return client.getSession();
    },
    'auth:getServerConfig': async () => deps.authClient?.getServerConfig() ?? identityServiceUnavailable(),
    'auth:setServerConfig': async (input) => {
      const client = deps.authClient ?? identityServiceUnavailable();
      const config = client.setServerConfig(input);
      deps.emit('auth:sessionChanged', { session: client.getSession() });
      return config;
    },
    'auth:checkServer': async () => deps.authClient?.checkServer() ?? identityServiceUnavailable(),
    'organization:getContext': async () => authClient().authorized<OrganizationCurrentResult>('/v1/organizations/current'),
    'organization:listPendingInvitations': async () =>
      authClient().authorized<PendingOrganizationInvitation[]>('/v1/organizations/invitations'),
    'organization:create': async (input) => authClient().authorized<OrganizationCurrentContext>('/v1/organizations', {
      method: 'POST', body: input,
    }),
    'organization:acceptInvitation': async (invitationId) =>
      authClient().authorized<OrganizationCurrentContext>(
        `/v1/organizations/invitations/${encodeURIComponent(invitationId)}/accept`, { method: 'POST' },
      ),
    'organization:listMembers': async () => authClient().authorized<OrganizationDirectory>('/v1/organizations/current/members'),
    'organization:inviteMember': async (input) => authClient().authorized<OrganizationInvitation>(
      '/v1/organizations/current/invitations', { method: 'POST', body: input },
    ),
    'organization:updateMember': async (input) => authClient().authorized<OrganizationMemberView>(
      `/v1/organizations/current/members/${encodeURIComponent(input.membershipId)}`, { method: 'PATCH', body: input },
    ),
    'organization:setMemberStatus': async (input) => authClient().authorized<OrganizationMemberView>(
      `/v1/organizations/current/members/${encodeURIComponent(input.membershipId)}/status`, { method: 'POST', body: input },
    ),
    'organization:removeMember': async (input) => authClient().authorized<{ removed: true }>(
      `/v1/organizations/current/members/${encodeURIComponent(input.membershipId)}`,
      { method: 'DELETE', body: { expectedUpdatedAt: input.expectedUpdatedAt } },
    ).then(() => undefined),
    'organization:revokeInvitation': async (invitationId) => authClient().authorized<{ revoked: true }>(
      `/v1/organizations/current/invitations/${encodeURIComponent(invitationId)}`, { method: 'DELETE' },
    ).then(() => undefined),
    'configurationBinding:getStatus': async () => deps.personalSync?.getBindingView() ?? identityServiceUnavailable(),
    'configurationBinding:bindCurrentWorkspace': async () => deps.personalSync?.bindCurrentWorkspace() ?? identityServiceUnavailable(),
    'configurationBinding:unbindCurrentWorkspace': async (input) => deps.personalSync?.unbindCurrentWorkspace(input.bindingId) ?? identityServiceUnavailable(),
    'configurationBinding:retry': async () => {
      const service = deps.personalSync ?? identityServiceUnavailable();
      await service.syncNow();
      return service.getBindingView();
    },
    'sync:getStatus': async () => deps.personalSync?.getStatus() ?? identityServiceUnavailable(),
    'sync:now': async () => deps.personalSync?.syncNow() ?? identityServiceUnavailable(),
    'sync:restore': async (input) => deps.personalSync?.restore(input) ?? identityServiceUnavailable(),

    'profile:list': async (query) => {
      return deps.profileRepo.list(query ?? undefined);
    },

    'profile:get': async (id) => requireProfile(id),

    'profile:reorder': async (input) => {
      const reordered = deps.profileRepo.reorder(input.profileIds);
      deps.audit.record('profile:reorder', 'profile', undefined, { profileIds: input.profileIds });
      return reordered;
    },

    'profileGroup:list': async () => deps.groupRepo.list(),

    'profileGroup:save': async (input) => {
      const id = input.id ?? randomUUID() as Uuid;
      const group = deps.groupRepo.save(input, id);
      deps.audit.record('profile-group:save', 'profile-group', id, { name: group.name });
      return group;
    },

    'profileGroup:delete': async (id) => {
      if (!deps.groupRepo.get(id)) {
        throw new ShadowEdgeError('E_PROFILE_GROUP_NOT_FOUND', `环境分组 ${id} 不存在`);
      }
      deps.profileRepo.transaction(() => {
        deps.profileRepo.clearGroup(id);
        deps.groupRepo.delete(id);
      });
      deps.audit.record('profile-group:delete', 'profile-group', id);
    },

    'profile:create': async (rawInput) => {
      const input = normalizeCreateInput(rawInput);
      const provisioningMode = input.provisioningMode === 'managed' ? 'managed' : 'custom';
      if (provisioningMode === 'custom') {
        assertCustomProfileQuota(1);
      } else if (!input.managedDevice) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '托管模式必须绑定有效的云端托管设备');
      }
      requireGroup(input.groupId);
      const primaryUpstreamIds = requireProfileRoute(input.proxyId, input.proxyUpstreamIds, '主线路');
      const backupUpstreamIds = requireProfileRoute(
        input.backupProxyId, input.backupProxyUpstreamIds, '备用线路',
      );
      if ((input.proxyUpstreamId && !input.proxyId) || (input.backupProxyUpstreamId && !input.backupProxyId)) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '前置代理必须跟随对应的主代理或备用代理配置');
      }
      if (input.backupProxyId && input.backupProxyId === input.proxyId) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '主代理与备用代理不能相同');
      }
      const selectedSite = input.platformSiteId ? findPlatformSite(input.platformSiteId) : undefined;
      if (selectedSite && selectedSite.platformTag !== input.platformTag) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '业务平台与所选站点不一致');
      }
      if (selectedSite && input.startupUrls?.length === 20 && !input.startupUrls.includes(selectedSite.url)) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '站点首页与自定义启动页合计不能超过 20 个');
      }
      const now = new Date().toISOString();
      const id = randomUUID() as Uuid;
      const kernelVersion = defaultKernelVersion();
      const seed = input.fingerprintSeed ?? randomUUID();
      const overrides = await geoFollowForPreviewOrCreate(input.proxyId, input.overrides, primaryUpstreamIds);
      const profile: BrowserProfile = {
        id,
        orgId: 'local',
        name: input.name,
        appearance: input.appearance,
        platformTag: input.platformTag,
        platformSiteId: selectedSite?.id,
        lankunProfileId: input.lankunProfileId ?? undefined,
        tiktokShopId: input.tiktokShopId ?? input.shopId ?? undefined,
        shopId: input.tiktokShopId ?? input.shopId ?? undefined,
        shopRegion: input.shopRegion ?? input.region ?? undefined,
        region: input.shopRegion ?? input.region ?? undefined,
        platformPolicyVersion: input.platformTag ? CURRENT_PLATFORM_POLICY_CATALOG_VERSION : undefined,
        groupId: input.groupId,
        tags: input.tags ?? [],
        favorite: false,
        allowMultiOpen: input.allowMultiOpen ?? true,
        provisioningMode,
        managedDevice: provisioningMode === 'managed' ? input.managedDevice : undefined,
        kernel: 'chromium-patched',
        kernelVersion,
        injectionVersion: CURRENT_FINGERPRINT_INJECTION_VERSION,
        // 缺省跟随宿主机平台（紫鸟式同系微调哲学）；显式指定则尊重用户选择
        fingerprint: generateFingerprint({
          seed,
          platform: input.platform ?? 'host',
          overrides,
          catalogVersion: CURRENT_CATALOG_VERSION,
          portraitVersion: CURRENT_FINGERPRINT_PORTRAIT_VERSION,
        }),
        proxyId: input.proxyId,
        proxyUpstreamIds: input.proxyId ? primaryUpstreamIds : [],
        proxyUpstreamId: input.proxyId ? primaryUpstreamIds.at(-1) : undefined,
        backupProxyId: input.backupProxyId,
        backupProxyUpstreamIds: input.backupProxyId ? backupUpstreamIds : [],
        backupProxyUpstreamId: input.backupProxyId ? backupUpstreamIds.at(-1) : undefined,
        proxyFailover: input.backupProxyId ? { enabled: input.proxyFailover?.enabled ?? true } : undefined,
        ownerId: 'local-user',
        sharedWith: [],
        storage: { userDataDir: managedProfilePath(profilesDir, id) },
        startupUrls: selectedSite
          ? [selectedSite.url, ...(input.startupUrls ?? []).filter((url) => url !== selectedSite.url)]
          : input.startupUrls ?? [],
        notes: input.notes,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      deps.profileRepo.save(profile);
      deps.audit.record('profile:create', 'profile', id, { name: input.name });
      deps.logger.info('创建环境', { profileId: id, name: input.name });
      return profile;
    },

    'profile:createMany': async ({ items }) =>
      settleSequential(items, (item) => handlers['profile:create'](item)),

    'profile:update': async ({ id, patch }) => {
      return updateProfile(id, patch);
    },

    'profile:updateMany': async (input) => {
      if (input.profileIds.length === 0 || input.profileIds.length > 100) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '每次批量编辑需选择 1–100 个环境');
      }
      const addTags = normalizeTags(input.addTags);
      const removeTags = normalizeTags(input.removeTags);
      const platformChange = normalizeBatchPlatformUpdate(input.platform);
      if (platformChange?.action === 'setSite') findPlatformSite(platformChange.siteId);
      if (input.startupUrls !== undefined && input.addStartupUrls !== undefined) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '替换和追加启动页不能同时提交');
      }
      if (input.proxyFailover !== undefined &&
        (!input.proxyFailover || typeof input.proxyFailover.enabled !== 'boolean')) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '故障切换策略无效');
      }
      const normalizeBatchProxyId = (value: Uuid | null): Uuid | undefined =>
        value === null || value === '' || value === DIRECT_PROXY_ID ? undefined : value;
      const proxyPatch: ProfileUpdateInput = {};
      if (input.proxyId !== undefined) proxyPatch.proxyId = normalizeBatchProxyId(input.proxyId);
      if (input.proxyUpstreamId !== undefined) {
        proxyPatch.proxyUpstreamId = normalizeBatchProxyId(input.proxyUpstreamId);
      }
      if (input.proxyUpstreamIds !== undefined) {
        proxyPatch.proxyUpstreamIds = input.proxyUpstreamIds === null ? [] : input.proxyUpstreamIds;
      }
      if (input.backupProxyId !== undefined) {
        proxyPatch.backupProxyId = normalizeBatchProxyId(input.backupProxyId);
      }
      if (input.backupProxyUpstreamId !== undefined) {
        proxyPatch.backupProxyUpstreamId = normalizeBatchProxyId(input.backupProxyUpstreamId);
      }
      if (input.backupProxyUpstreamIds !== undefined) {
        proxyPatch.backupProxyUpstreamIds = input.backupProxyUpstreamIds === null
          ? [] : input.backupProxyUpstreamIds;
      }
      if (input.proxyFailover !== undefined) proxyPatch.proxyFailover = input.proxyFailover;
      if (input.groupId === undefined && addTags.length === 0 && removeTags.length === 0 &&
        platformChange === undefined &&
        input.startupUrls === undefined && (input.addStartupUrls?.length ?? 0) === 0 &&
        Object.keys(proxyPatch).length === 0) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '请至少选择一项分组、标签、平台站点、启动页或线路修改');
      }
      return settleSequential(input.profileIds, (id) => {
        const profile = requireProfile(id);
        const tags = mergeProfileTags(profile.tags, addTags, removeTags);
        let startupPatch: ProfileUpdateInput = {};
        let preserveSiteSelection = false;
        if (input.startupUrls !== undefined) {
          startupPatch = { startupUrls: input.startupUrls };
        } else if (input.addStartupUrls && input.addStartupUrls.length > 0) {
          const additions = normalizeStartupUrls(input.addStartupUrls);
          startupPatch = {
            startupUrls: [...new Set([...profile.startupUrls, ...additions])],
          };
          preserveSiteSelection = true;
        }
        return updateProfile(id, {
          ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
          ...(addTags.length > 0 || removeTags.length > 0 ? { tags } : {}),
          ...startupPatch,
          ...proxyPatch,
        }, { followProxyGeo: false, preserveSiteSelection, platformChange });
      });
    },

    'profile:prepareKernelUpgrade': async ({ profileId, targetVersion }) => {
      const source = requireProfile(profileId);
      const distribution = requireKernelDistribution();
      const clone = prepareKernelUpgrade(source, targetVersion, distribution, profilesDir);
      const pendingState = deps.storageStateRepo.reveal(source.id);
      deps.profileRepo.transaction(() => {
        deps.profileRepo.save(clone);
        if (pendingState) deps.storageStateRepo.save(clone.id, pendingState);
      });
      deps.audit.record('profile:kernel-upgrade-prepare', 'profile', clone.id, {
        sourceProfileId: source.id,
        fromVersion: source.kernelVersion,
        targetVersion,
      });
      return clone;
    },
    'profile:commitKernelUpgrade': async ({ profileId, upgradeProfileId, confirmed }) => {
      const source = requireProfile(profileId);
      const clone = requireProfile(upgradeProfileId);
      const updated = commitKernelUpgrade(source, clone, confirmed, requireKernelDistribution());
      deps.profileRepo.save(updated);
      deps.audit.record('profile:kernel-upgrade-commit', 'profile', source.id, {
        upgradeProfileId,
        fromVersion: source.kernelVersion,
        targetVersion: updated.kernelVersion,
        confirmed,
      });
      return updated;
    },

    'platformPolicy:list': async () => listPlatformPolicyCatalog(),
    'profile:switchSite': async ({ profileId, siteId }) => {
      const current = requireProfile(profileId);
      if (current.status === 'launching') {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '环境正在启动，请稍后再切换站点');
      }
      const selected = findPlatformSite(siteId);
      if (current.proxyId) checkPlatformRegion(
        { ...current, platformTag: selected.platformTag, platformSiteId: selected.id,
          platformPolicyVersion: CURRENT_PLATFORM_POLICY_CATALOG_VERSION, startupUrls: [selected.url] },
        await getProxyHealth(current.proxyId, false, getProfileUpstreamIds(current)),
      );
      const profile: BrowserProfile = {
        ...current,
        platformTag: selected.platformTag,
        platformSiteId: selected.id,
        platformPolicyVersion: CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
        startupUrls: [selected.url],
        updatedAt: new Date().toISOString(),
      };
      deps.profileRepo.save(profile);
      const opened = current.status === 'running' && kernel.supportsAutomationContext(profileId);
      const failures = opened
        ? await openStartupPages(kernel.getAutomationContext(profileId), [selected.url])
        : [];
      deps.audit.record('profile:switch-site', 'profile', profileId, {
        siteId,
        fromCatalogVersion: current.platformPolicyVersion,
        catalogVersion: profile.platformPolicyVersion,
      });
      if (failures.length > 0) {
        deps.emit('app:toast', { level: 'warn', message: '目标站点未能加载，但站点配置已保存，环境仍保持运行' });
      }
      return { profile, opened, failures };
    },

    'profile:delete': async (id) => {
      const profile = requireProfile(id);
      if (kernel.isActive(id)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '环境仍在运行或启动中，请先停止后再移入回收站');
      }
      const now = new Date().toISOString();
      deps.profileRepo.moveToTrash(id, now);
      deps.audit.record('profile:trash', 'profile', id);
      return { ...profile, status: 'idle', deletedAt: now, updatedAt: now };
    },

    'profile:restore': async (id) => {
      const profile = deps.profileRepo.getIncludingDeleted(id);
      if (!profile) throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', `环境 ${id} 不存在`);
      if (profile.deletedAt) {
        if ((profile.provisioningMode ?? 'custom') !== 'managed') {
          assertCustomProfileQuota(1);
        }
        const now = new Date().toISOString();
        deps.profileRepo.restore(id, now);
        deps.audit.record('profile:restore', 'profile', id);
        return { ...profile, deletedAt: undefined, updatedAt: now };
      }
      return profile;
    },

    'profile:deletePermanent': async (id) => {
      const profile = deps.profileRepo.getIncludingDeleted(id);
      if (!profile) throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', `环境 ${id} 不存在`);
      if (!profile.deletedAt) throw new ShadowEdgeError('E_PROFILE_INVALID', '请先将环境移入回收站，再执行永久删除');
      if (kernel.isActive(id)) throw new ShadowEdgeError('E_PROFILE_BUSY', '环境仍在运行，无法永久删除');
      deleteProfileWithDirectory(deps.profileRepo, profilesDir, profile);
      deps.audit.record('profile:delete', 'profile', id);
    },

    'profile:getProxyStatus': async (profileId) => {
      const profile = requireProfile(profileId);
      return kernel.getProxyStatus(profileId) ?? {
        profileId,
        active: 'primary',
        primaryProxyId: profile.proxyId,
        backupProxyId: profile.backupProxyId,
        switchedHostCount: 0,
        routes: [],
      };
    },

    'profile:checkProxyChain': async (profileId) => {
      const profile = requireProfile(profileId);
      const route = await handlers['profile:getProxyStatus'](profileId);
      const inspect = async (proxyId: Uuid, upstreamIds: Uuid[] = []): Promise<ProxyHealth> => {
        try {
          const health = await getProxyHealth(proxyId, true, upstreamIds);
          deps.emit('proxy:health', health);
          return health;
        } catch (error) {
          const health: ProxyHealth = {
            proxyId,
            checkedAt: new Date().toISOString(),
            reachable: false,
            error: error instanceof Error ? error.message : String(error),
          };
          deps.emit('proxy:health', health);
          return health;
        }
      };
      const upstreamResults = new Map<Uuid, Promise<ProxyHealth>>();
      const inspectUpstream = (upstreamId: Uuid): Promise<ProxyHealth> => {
        const existing = upstreamResults.get(upstreamId);
        if (existing) return existing;
        const request = inspect(upstreamId);
        upstreamResults.set(upstreamId, request);
        return request;
      };
      // 主备完整链路仍串行；各自前置自检与完整链路并行，不缩短任何网络超时。
      const primaryIds = getProfileUpstreamIds(profile);
      const backupIds = getBackupUpstreamIds(profile);
      const primaryRequest = profile.proxyId ? inspect(profile.proxyId, primaryIds) : undefined;
      const primaryUpstreamRequests = primaryIds.map(inspectUpstream);
      const primary = primaryRequest ? await primaryRequest : undefined;
      const primaryUpstreams = await Promise.all(primaryUpstreamRequests);
      const backupRequest = profile.backupProxyId
        ? inspect(profile.backupProxyId, backupIds) : undefined;
      const backupUpstreamRequests = backupIds.map(inspectUpstream);
      const backup = backupRequest ? await backupRequest : undefined;
      const backupUpstreams = await Promise.all(backupUpstreamRequests);
      return {
        profileId,
        checkedAt: new Date().toISOString(),
        route,
        primary,
        backup,
        primaryUpstreams,
        backupUpstreams,
        primaryUpstream: primaryUpstreams.at(-1),
        backupUpstream: backupUpstreams.at(-1),
        restartRequired: kernel.isActive(profileId) && route.active !== 'primary',
      };
    },

    'profile:checkProxyChainMany': async ({ profileIds }) =>
      settleConcurrent(profileIds, (id) => handlers['profile:checkProxyChain'](id), 3),

    'profile:restorePrimaryProxy': async (profileId) => {
      const profile = requireProfile(profileId);
      if (!kernel.isActive(profileId)) {
        throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '环境未在运行，无需切回代理');
      }
      if (!profile.proxyId && !profile.backupProxyId) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '环境未配置主代理');
      }
      // 每次点击都绕过健康缓存；后台“已恢复”事件只用于展示，不能代替本次操作确认。
      if (profile.proxyId) {
        const health = await getProxyHealth(profile.proxyId, true, getProfileUpstreamIds(profile));
        deps.emit('proxy:health', health);
        if (!health.reachable) {
          throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '主代理完整链路仍不可用，已保持当前路由', {
            retryable: true,
          });
        }
      }
      const restored = kernel.restorePrimaryProxy(profileId);
      deps.audit.record('profile:restorePrimaryProxy', 'profile', profileId);
      return restored;
    },

    'profile:listProxyResourceRoutes': async (profileId) => {
      requireProfile(profileId);
      return deps.profileRepo.listProxyResourceRoutes(profileId);
    },

    'profile:upsertProxyResourceRoute': async (input) => {
      const profile = requireProfile(input.profileId);
      if (!profile.backupProxyId) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '请先配置备用代理，再添加固定资源路由');
      }
      const target = normalizeProxyTarget(input);
      const existing = deps.profileRepo.listProxyResourceRoutes(profile.id).find((route) =>
        route.scheme === target.scheme && route.host === target.host && route.port === target.port);
      const now = new Date().toISOString();
      const route: ProxyResourceRoute = {
        profileId: profile.id,
        scheme: target.scheme,
        host: target.host,
        port: target.port,
        mode: 'backup-only',
        source: 'manual',
        evidenceCount: existing?.evidenceCount ?? 0,
        lastEvidenceAt: existing?.lastEvidenceAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      deps.profileRepo.saveProxyResourceRoute(route);
      kernel.upsertProxyResourceRoute(route);
      deps.audit.record('profile:upsertProxyResourceRoute', 'profile', profile.id);
      return route;
    },

    'profile:deleteProxyResourceRoute': async (input) => {
      requireProfile(input.profileId);
      const target = normalizeProxyTarget(input);
      const normalized = { profileId: input.profileId, ...target };
      deps.profileRepo.deleteProxyResourceRoute(normalized);
      kernel.removeProxyResourceRoute(input.profileId, target);
      deps.audit.record('profile:deleteProxyResourceRoute', 'profile', input.profileId);
    },

    'profile:launch': async (options) => {
      const existing = launchRequests.get(options.profileId);
      if (existing) return existing;
      const request = (async () => {
        const profile = requireProfile(options.profileId);
        if (kernel.isActive(profile.id)) {
          throw new ShadowEdgeError('E_PROFILE_BUSY', `环境 ${profile.id} 已在运行或启动中`);
        }
        if (
          profile.provisioningMode === 'managed' &&
          profile.managedDevice &&
          Number.isFinite(Date.parse(profile.managedDevice.expiresAt)) &&
          Date.parse(profile.managedDevice.expiresAt) <= Date.now()
        ) {
          throw new ShadowEdgeError(
            'E_MANAGED_DEVICE_EXPIRED',
            '该窗口绑定的托管设备已到期，请续费或更换设备后再启动（为防关联不会回退直连）',
          );
        }
        // 在线状态下校验云端安全启动闸门（店铺锁 / 登录时段 / 新终端审批）；离线时不阻断本地容灾。
        let runtimePolicy: RuntimeSecurityPolicy | undefined;
        let teamBookmarks: Array<{ id: string; title: string; url: string; folder: string; sortOrder: number }> = [];
        let teamExtensionPaths: string[] = [];
        if (deps.authClient?.getSession()) {
          try {
            const gate = await deps.authClient.authorized<{
              allowed: boolean;
              disableDevTools?: boolean;
              urlBlocklist?: string[];
              urlAllowlist?: string[];
              domBlockRules?: RuntimeSecurityPolicy['domBlockRules'];
            }>(`/v1/profiles/${encodeURIComponent(profile.id)}/launch-check`, {
              method: 'POST',
            });
            runtimePolicy = {
              disableDevTools: Boolean(gate.disableDevTools),
              urlBlocklist: gate.urlBlocklist ?? [],
              urlAllowlist: gate.urlAllowlist ?? [],
              domBlockRules: gate.domBlockRules ?? [],
            };
          } catch (gateErr) {
            if (gateErr instanceof ShadowEdgeError && gateErr.code === 'E_PERMISSION_DENIED') {
              throw gateErr;
            }
          }
          try {
            const bmRes = await deps.authClient.authorized<{ bookmarks: typeof teamBookmarks }>('/v1/team/bookmarks');
            teamBookmarks = bmRes.bookmarks ?? [];
          } catch {
            // 离线或未配置时静默跳过
          }
          try {
            const extRes = await deps.authClient.authorized<{ extensions: Array<{ sourceUrl: string; enabled: boolean }> }>('/v1/team/extensions');
            teamExtensionPaths = (extRes.extensions ?? [])
              .filter((e) => e.enabled && e.sourceUrl && existsSync(e.sourceUrl))
              .map((e) => e.sourceUrl);
          } catch {
            // 离线或无本地路径时静默跳过
          }
        }
        let primaryExitIp: string | undefined;
        await runLaunchGate(
          { profile, ignoreProxyCheck: options.ignoreProxyCheck },
          {
            checkProxy: async (proxyId) => {
              const health = await getProxyHealth(
                proxyId,
                false,
                proxyId === profile.proxyId
                  ? getProfileUpstreamIds(profile)
                  : getBackupUpstreamIds(profile),
              );
              if (proxyId === profile.proxyId && health.reachable) primaryExitIp = health.exitIp;
              return health;
            },
          },
        );
        deps.profileRepo.save({ ...profile, status: 'launching' });
        deps.emit('profile:status', { profileId: profile.id, status: 'launching' });
        const hadExistingDirectory = existsSync(managedProfilePath(profilesDir, profile.id));
        let restoredHistoryDirectory = false;
        let launchCompleted = false;
        try {
          const pendingState = deps.storageStateRepo.reveal(profile.id);
          let runtimeState = pendingState;
          // History 必须在 Chromium 创建锁文件前恢复；已有目录则优先保留崩溃前的更新状态。
          if (!hadExistingDirectory) {
            await restoreProfileHistory(managedProfilePath(profilesDir, profile.id), pendingState?.history);
            restoredHistoryDirectory = pendingState?.history !== undefined;
          }
          const profileDir = managedProfilePath(profilesDir, profile.id);
          const extraArgs = [...(options.extraArgs ?? [])];
          const extensionDirs = [...teamExtensionPaths];
          if (runtimePolicy) {
            const guardDir = prepareSecurityGuardExtension(profileDir, runtimePolicy);
            if (guardDir) extensionDirs.unshift(guardDir);
          }
          if (teamBookmarks.length > 0) {
            injectTeamBookmarks(profileDir, teamBookmarks);
          }
          if (extensionDirs.length > 0) {
            extraArgs.push(`--load-extension=${extensionDirs.join(',')}`);
          }
          const result = await kernel.launch(profile, { ...options, primaryExitIp, extraArgs });
          launchCompleted = true;
          // 同步检查避免在 await 间隙浏览器退出后，又被这里写回 running。
          if (!kernel.isActive(profile.id)) {
            throw new ShadowEdgeError('E_KERNEL_LAUNCH_FAILED', '浏览器在启动完成后立即退出', {
              retryable: true,
            });
          }
          if (kernel.supportsAutomationContext(profile.id)) {
            try {
              await restoreOrCheckpointState(
                kernel,
                profile.id,
                hadExistingDirectory,
                pendingState,
                (state) => {
                  runtimeState = state;
                  deps.storageStateRepo.save(profile.id, state);
                },
              );
              const ipCheckUrl = deps.ipCheckUrl ?? STARTUP_IP_CHECK_URL;
              const startupFailures = await openStartupPages(
                kernel.getAutomationContext(profile.id),
                resolveStartupUrls(ipCheckUrl, profile.startupUrls, pendingState),
                {
                  forceInitialNavigation: true,
                  timeoutMs: 10000,
                  beforeNavigate: async (page, url, index) => {
                    if (index !== 0 || url !== ipCheckUrl || (!profile.proxyId && !profile.backupProxyId)) return;
                    try {
                      // 代理锁定后仍显式设置 proxy，保持启动出口检查的语义明确。
                      await kernel.setTabProxyMode(profile.id, page, 'proxy');
                    } catch (error) {
                      // 旧内核/Patchright 已是全环境代理，无需伪装支持逐 Tab。
                      if (error instanceof ShadowEdgeError
                          && error.code === 'E_KERNEL_CAPABILITY_UNSUPPORTED') return;
                      throw error;
                    }
                  },
                },
              );
              if (pendingState && !hadExistingDirectory) {
                await restoreSessionStorage(kernel.getAutomationContext(profile.id), pendingState);
              }
              stopTabTracking(profile.id);
              const context = kernel.getAutomationContext(profile.id);
              if (deps.accountRepo.passkeys.hasCredentials(profile.id)) {
                await passkeys.attachProfile(profile.id, context).catch((error: unknown) => {
                  deps.logger.warn('Passkey 自动恢复失败', { profileId: profile.id, error: String(error) });
                  deps.emit('app:toast', {
                    level: 'warn',
                    message: 'Passkey 未能自动恢复，账号密码和登录态功能不受影响',
                  });
                });
              }
              const checkpoint = (patch: Partial<BrowserStorageState>): void => {
                try {
                  const state = { ...(runtimeState ?? { cookies: [], origins: [] }), ...patch };
                  runtimeState = state;
                  deps.storageStateRepo.save(profile.id, state);
                } catch (error) {
                  // 增量检查点失败不中断业务浏览器，正常关闭仍会尝试完整快照。
                  deps.logger.warn('增量保存环境状态失败', { profileId: profile.id, error: String(error) });
                }
              };
              const stopOpenTabs = trackOpenTabs(context, (openTabs) => checkpoint({ openTabs }));
              const stopCookies = trackSessionCookies(context, (cookies) => checkpoint({ cookies }));
              tabTrackers.set(profile.id, () => { stopOpenTabs(); stopCookies(); });
              for (const failure of startupFailures) {
                deps.audit.record('profile:startup-url-failed', 'profile', profile.id, {
                  url: failure.url,
                });
              }
              if (startupFailures.length > 0) {
                deps.emit('app:toast', {
                  level: 'warn',
                  message: `${startupFailures.length} 个启动页面未能加载，环境仍保持运行`,
                });
              }
            } catch (error) {
              await passkeys.detachProfile(profile.id);
              await kernel.close(profile.id).catch(() => undefined);
              throw new ShadowEdgeError('E_KERNEL_LAUNCH_FAILED', '浏览器状态恢复或启动页面初始化失败，请重试', {
                retryable: true,
                cause: error,
              });
            }
          }
          deps.profileRepo.save({ ...profile, status: 'running', lastUsedAt: result.startedAt });
          deps.sessions.start(result);
          deps.audit.record('profile:launch', 'profile', profile.id, { sessionId: result.sessionId });
          deps.emit('profile:status', { profileId: profile.id, status: 'running' });
          return result;
        } catch (error) {
          stopTabTracking(profile.id);
          // 并发请求失败不能把另一个已成功/正在启动的会话误标为 idle。
          if (!kernel.isActive(profile.id)) {
            deps.profileRepo.save({ ...profile, status: 'idle' });
            deps.emit('profile:status', { profileId: profile.id, status: 'idle' });
            if (restoredHistoryDirectory && !launchCompleted) {
              // 本次只 materialize 了待恢复快照，启动未成功；回滚目录，下次仍按完整快照恢复。
              removeProfileDirectory(profilesDir, profile);
            }
          }
          deps.audit.record('profile:launch-failed', 'profile', profile.id);
          throw error;
        }
      })();
      launchRequests.set(options.profileId, request);
      try {
        return await request;
      } finally {
        if (launchRequests.get(options.profileId) === request) launchRequests.delete(options.profileId);
      }
    },

    'profile:launchMany': async ({ items }) =>
      settleSequential(items, (item) => handlers['profile:launch'](item)),

    'profile:close': async (id) => {
      const profile = requireProfile(id);
      const releaseClose = rpaEngine.beginProfileClose(id);
      try {
        stopTabTracking(id);
        try {
          await passkeys.detachProfile(id);
          let captured: Awaited<ReturnType<typeof captureStorageState>> | undefined;
          await kernel.close(id, {
            beforeClose: async (context) => {
              try {
                captured = await captureStorageState(context);
              } catch (error) {
                throw storageStateFailure('浏览器状态捕获失败，已保留原数据目录', error);
              }
            },
          });
          if (captured) {
            try {
              const history = await captureProfileHistory(managedProfilePath(profilesDir, id));
              deps.storageStateRepo.checkpoint(id, history ? { ...captured, history } : captured, 'close');
              removeProfileDirectory(profilesDir, profile);
            } catch (error) {
              throw storageStateFailure('加密快照保存或原目录清理失败，请检查磁盘后重试', error);
            }
          }
        } finally {
          deps.profileRepo.save({ ...profile, status: 'idle' });
          deps.sessions.end(id);
          deps.audit.record('profile:close', 'profile', id);
          deps.emit('profile:status', { profileId: id, status: 'idle' });
          proxyRecovery.stopProfile(id);
        }
      } finally {
        releaseClose();
      }
    },

    'profile:closeMany': async ({ profileIds }) =>
      settleSequential(profileIds, async (profileId) => {
        await handlers['profile:close'](profileId);
        return { profileId };
      }),

    'profile:listDownloads': async ({ profileId }) => {
      const profile = requireProfile(profileId);
      const snapshot = existsSync(join(profile.storage.userDataDir, 'Default', 'History'))
        ? undefined
        : deps.storageStateRepo.reveal(profile.id)?.history;
      const downloads = await readDownloadHistory({
        userDataDir: profile.storage.userDataDir,
        ...(snapshot ? { snapshot } : {}),
      });
      return downloads.map((download) => download.item);
    },

    'profile:showDownloadInFolder': async ({ profileId, downloadId }) => {
      const profile = requireProfile(profileId);
      if (!/^\d+$/.test(downloadId)) {
        throw new ShadowEdgeError('E_DOWNLOAD_NOT_FOUND', '下载记录不存在或已被清除');
      }
      const snapshot = existsSync(join(profile.storage.userDataDir, 'Default', 'History'))
        ? undefined
        : deps.storageStateRepo.reveal(profile.id)?.history;
      const [download] = await readDownloadHistory({
        userDataDir: profile.storage.userDataDir,
        ...(snapshot ? { snapshot } : {}),
        downloadId,
      });
      if (!download) {
        throw new ShadowEdgeError('E_DOWNLOAD_NOT_FOUND', '下载记录不存在或已被清除');
      }
      if (!download.filePath) {
        throw new ShadowEdgeError(
          'E_DOWNLOAD_FILE_MISSING',
          '文件已被移动、删除或由旧版临时目录清理，请打开下载目录重新查找',
        );
      }
      if (!deps.revealDownload) {
        throw new ShadowEdgeError('E_DOWNLOAD_OPEN_FAILED', '当前环境不支持定位下载文件');
      }
      try {
        await deps.revealDownload(download.filePath);
      } catch (error) {
        throw new ShadowEdgeError('E_DOWNLOAD_OPEN_FAILED', '无法打开文件所在位置，请重试', {
          retryable: true,
          cause: error,
        });
      }
      deps.audit.record('profile:showDownloadInFolder', 'profile', profile.id, { downloadId });
    },

    'profile:openDownloadsFolder': async ({ profileId }) => {
      requireProfile(profileId);
      try {
        mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
      } catch (error) {
        throw new ShadowEdgeError(
          'E_DOWNLOAD_OPEN_FAILED',
          '无法创建下载目录，请检查系统“下载”文件夹的写入权限',
          { retryable: true, cause: error },
        );
      }
      if (!deps.openDownloadsFolder) {
        throw new ShadowEdgeError('E_DOWNLOAD_OPEN_FAILED', '当前环境不支持打开下载目录');
      }
      try {
        await deps.openDownloadsFolder(downloadsDir);
      } catch (error) {
        throw new ShadowEdgeError('E_DOWNLOAD_OPEN_FAILED', '无法打开下载目录，请重试', {
          retryable: true,
          cause: error,
        });
      }
    },

    'profile:openDownloadsPage': async ({ profileId }) => {
      requireProfile(profileId);
      await kernel.openDownloadsPage(profileId);
    },

    'profile:openNotificationSettings': async ({ profileId }) => {
      requireProfile(profileId);
      await kernel.openNotificationSettings(profileId);
    },

    'profile:export': async ({ profileId, passphrase }) => {
      const profile = requireProfile(profileId);
      const backup = await exportProfileBackup(
        backupDeps(),
        profileId,
        passphrase,
      );
      if (!deps.saveProfileBackup) {
        throw new ShadowEdgeError('E_INTERNAL', '当前环境不支持保存备份文件');
      }
      const safeName = profile.name.replace(/[\\/:*?"<>|]/g, '_');
      const path = await deps.saveProfileBackup(`${safeName}.sebackup`, backup.contents);
      deps.audit.record('profile:export', 'profile', profileId, {
        saved: path !== undefined,
        cookieCount: backup.cookieCount,
        originCount: backup.originCount,
        indexedDbCount: backup.indexedDbCount,
        opfsFileCount: backup.opfsFileCount,
      });
      return {
        saved: path !== undefined,
        path,
        cookieCount: backup.cookieCount,
        originCount: backup.originCount,
        indexedDbCount: backup.indexedDbCount,
        opfsFileCount: backup.opfsFileCount,
      };
    },

    'profile:exportInventory': async ({ profileIds }) => {
      const uniqueIds = [...new Set(profileIds)];
      if (uniqueIds.length === 0) {
        throw new ShadowEdgeError('E_INVALID_INPUT', '没有可导出的环境');
      }
      // 先逐项验证当前工作区归属，任何一项失败都不写出残缺清单。
      const selected = uniqueIds.map(requireProfile);
      const contents = buildProfileInventoryCsv(selected, deps.groupRepo.list());
      if (!deps.saveProfileInventory) {
        throw new ShadowEdgeError('E_INTERNAL', '当前环境不支持保存环境清单');
      }
      const date = new Date().toISOString().slice(0, 10);
      let path: string | undefined;
      try {
        path = await deps.saveProfileInventory(`shadowedge-environments-${date}.csv`, contents);
      } catch (error) {
        if (isShadowEdgeError(error)) throw error;
        throw new ShadowEdgeError('E_INTERNAL', '无法保存环境清单，请检查保存位置和文件权限后重试', {
          cause: error,
          retryable: true,
        });
      }
      deps.audit.record('profile:exportInventory', 'profile', undefined, {
        saved: path !== undefined,
        profileCount: selected.length,
      });
      return { saved: path !== undefined, path, exportedCount: selected.length };
    },

    'profile:import': async ({ passphrase, name, contents }) => {
      const source = contents ?? await deps.readProfileBackup?.();
      if (source === undefined) return { imported: false, cookieCount: 0, originCount: 0, indexedDbCount: 0, opfsFileCount: 0 };
      const imported = importProfileBackup(
        backupDeps(),
        { contents: source, passphrase, name },
      );
      deps.audit.record('profile:import', 'profile', imported.profile.id, {
        cookieCount: imported.cookieCount,
        originCount: imported.originCount,
        indexedDbCount: imported.indexedDbCount,
        opfsFileCount: imported.opfsFileCount,
      });
      return { imported: true, ...imported };
    },

    'profileState:listVersions': async (profileId) => {
      requireProfile(profileId);
      return deps.storageStateRepo.listVersions(profileId);
    },

    'profileState:checkpoint': async (profileId) => {
      const profile = requireProfile(profileId);
      if (launchRequests.has(profileId) && profile.status !== 'running') {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '环境仍在启动检查中，请等待启动完成后再保存登录态版本');
      }
      if (kernel.isActive(profileId)) {
        const state = await captureStorageState(kernel.getAutomationContext(profileId));
        const history = await captureProfileHistory(managedProfilePath(profilesDir, profileId));
        // 只新增历史版本；运行中的增量追踪仍拥有“当前快照”的写入顺序。
        const version = deps.storageStateRepo.saveVersion(profileId, history ? { ...state, history } : state, 'manual');
        deps.audit.record('profileState:checkpoint', 'profile', profileId, { versionId: version.id, live: true });
        return version;
      }
      const state = deps.storageStateRepo.reveal(profileId);
      if (!state) {
        throw new ShadowEdgeError('E_STORAGE_STATE_NOT_FOUND', '当前还没有可保存的登录态，请先启动环境并正常停止一次');
      }
      const version = deps.storageStateRepo.checkpoint(profileId, state, 'manual');
      deps.audit.record('profileState:checkpoint', 'profile', profileId, { versionId: version.id, live: false });
      return version;
    },

    'profileState:restore': async ({ profileId, versionId, confirmed }) => {
      requireProfile(profileId);
      if (!confirmed) throw new ShadowEdgeError('E_INVALID_INPUT', '请确认恢复此登录态版本');
      if (launchRequests.has(profileId) || kernel.isActive(profileId)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止环境，再恢复登录态历史版本');
      }
      if (existsSync(managedProfilePath(profilesDir, profileId))) {
        throw new ShadowEdgeError(
          'E_STORAGE_STATE_FAILED',
          '检测到尚未收口的浏览器目录，请先启动并正常停止环境，再恢复历史版本',
        );
      }
      const result = deps.storageStateRepo.restore(profileId, versionId);
      deps.audit.record('profileState:restore', 'profile', profileId, {
        versionId,
        safetyVersionId: result.safetyVersion?.id,
      });
      return result;
    },

    'profileState:listCloud': async (profileId) => {
      requireProfile(profileId);
      const service = deps.profileStateSync ?? identityServiceUnavailable();
      return (await service.list(profileId)).map((object) => object.descriptor);
    },

    'profileState:upload': async (profileId) => {
      requireProfile(profileId);
      if (launchRequests.has(profileId) || kernel.isActive(profileId)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止环境，再上传完整登录态检查点');
      }
      const service = deps.profileStateSync ?? identityServiceUnavailable();
      const result = await service.uploadCurrent(profileId);
      deps.audit.record('profileState:upload', 'profile', profileId, {
        stateGeneration: result.descriptor.stateGeneration,
        created: result.created,
      });
      return result;
    },

    'profileState:restoreCloud': async ({ profileId, deviceId, stateGeneration, confirmed }) => {
      requireProfile(profileId);
      if (!confirmed) throw new ShadowEdgeError('E_INVALID_INPUT', '请确认恢复此云端登录态版本');
      if (launchRequests.has(profileId) || kernel.isActive(profileId)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止环境，再恢复云端登录态版本');
      }
      if (existsSync(managedProfilePath(profilesDir, profileId))) {
        throw new ShadowEdgeError(
          'E_STORAGE_STATE_FAILED',
          '检测到尚未收口的浏览器目录，请先启动并正常停止环境，再恢复云端版本',
        );
      }
      const service = deps.profileStateSync ?? identityServiceUnavailable();
      const downloaded = await service.download(profileId, deviceId, stateGeneration);
      const result = deps.storageStateRepo.restoreState(profileId, downloaded.state);
      deps.audit.record('profileState:restoreCloud', 'profile', profileId, {
        deviceId,
        stateGeneration,
        safetyVersionId: result.safetyVersion?.id,
      });
      return { restored: true, descriptor: downloaded.descriptor, ...result };
    },

    'workspace:exportBackup': async ({ passphrase, includeLoginState }) => {
      if (!deps.saveProfileBackup) {
        throw new ShadowEdgeError('E_INTERNAL', '当前环境不支持保存备份文件');
      }
      const backup = await createWorkspaceBackup(workspaceBackupDeps(), { passphrase, includeLoginState });
      const date = new Date().toISOString().slice(0, 10);
      const path = await deps.saveProfileBackup(`shadowedge-workspace-${date}.sebackup`, backup.contents);
      deps.audit.record('workspace:exportBackup', 'workspace', undefined, {
        saved: path !== undefined,
        includesLoginState: backup.summary.loginStateCount > 0,
        ...backup.summary,
      });
      return { saved: path !== undefined, path, summary: backup.summary };
    },

    'workspace:previewBackup': async ({ passphrase, contents }) => {
      const currentProfileCount = deps.profileRepo.list().length;
      const source = contents ?? await deps.readProfileBackup?.();
      if (source === undefined) return { opened: false, currentProfileCount };
      const backup = openWorkspaceBackup(source, passphrase);
      pruneWorkspacePreviews();
      const ticket = randomUUID();
      workspacePreviews.set(ticket, { backup, expiresAt: Date.now() + 10 * 60 * 1000 });
      pruneWorkspacePreviews();
      return {
        opened: true,
        ticket,
        backup: workspaceBackupMetadata(backup),
        currentProfileCount,
      };
    },

    'workspace:restoreBackup': async ({ ticket, replaceLocal }) => {
      pruneWorkspacePreviews();
      const preview = workspacePreviews.get(ticket);
      if (!preview) {
        throw new ShadowEdgeError('E_BACKUP_INVALID', '备份预览已过期，请重新选择文件并输入口令');
      }
      const summary = await restoreWorkspaceBackup(workspaceBackupDeps(), preview.backup, replaceLocal);
      workspacePreviews.delete(ticket);
      deps.audit.record('workspace:restoreBackup', 'workspace', undefined, summary);
      return { restored: true, summary };
    },

    'fingerprint:preview': async ({
      seed, proxyId, proxyUpstreamIds, proxyUpstreamId, platform, overrides,
    }) =>
      generateFingerprint({
        seed,
        platform: platform ?? 'host',
        overrides: await geoFollowForPreviewOrCreate(
          proxyId,
          overrides,
          selectedUpstreamIds({ proxyUpstreamIds, proxyUpstreamId }),
        ),
        catalogVersion: CURRENT_CATALOG_VERSION,
        portraitVersion: CURRENT_FINGERPRINT_PORTRAIT_VERSION,
      }),

    'fingerprint:audit': async (id) => auditFingerprint(requireProfile(id).fingerprint),
    'fingerprint:rotate': async (profileId) => {
      const profile = requireProfile(profileId);
      if (kernel.isActive(profileId) || profile.status === 'launching') {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止环境，再更换指纹；新画像下次启动生效');
      }
      const environmentOverrides: Partial<FingerprintProfile> = {
        timezone: profile.fingerprint.timezone,
        languages: profile.fingerprint.languages,
        ...(profile.fingerprint.geolocation
          ? { geolocation: profile.fingerprint.geolocation }
          : {}),
      };
      const fingerprint = generateFingerprint({
        seed: randomBytes(32).toString('hex'),
        platform: profile.fingerprint.platform,
        catalogVersion: profile.fingerprint.catalogVersion,
        overrides: environmentOverrides,
        // 轮换本身会生成全新身份，显式使用当前规则；读取/启动旧画像时仍保持原版本不变。
        portraitVersion: CURRENT_FINGERPRINT_PORTRAIT_VERSION,
      });
      const audit = auditFingerprint(fingerprint);
      if (!audit.consistent) {
        throw new ShadowEdgeError(
          'E_FINGERPRINT_INCONSISTENT',
          `新指纹未通过一致性检查：${audit.issues.join('；')}`,
          { details: { issues: audit.issues } },
        );
      }
      const updated: BrowserProfile = {
        ...profile,
        fingerprint,
        updatedAt: new Date().toISOString(),
      };
      deps.profileRepo.save(updated);
      deps.audit.record('fingerprint:rotate', 'profile', profileId, {
        catalogVersion: fingerprint.catalogVersion,
      });
      return updated;
    },
    'fingerprint:resolveProxyOverrides': async ({ proxyId, proxyUpstreamIds, proxyUpstreamId }) => {
      const upstreamIds = selectedUpstreamIds({ proxyUpstreamIds, proxyUpstreamId });
      const health = await getProxyHealth(proxyId, true, upstreamIds);
      deps.emit('proxy:health', health);
      if (!health.reachable || !health.geo?.timezone) {
        throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '未获取到主代理出口时区，请先检查完整代理链路', {
          retryable: true,
        });
      }
      const derived = deriveGeoOverrides(health.geo);
      return {
        ...(derived.timezone ? { timezone: derived.timezone } : {}),
        ...(derived.languages ? { languages: derived.languages } : {}),
        ...(derived.geolocation ? { geolocation: derived.geolocation } : {}),
      };
    },
    'audit:list': async (query) => deps.audit.list(query),

    'kernel:getStatus': async () => deps.kernelRuntime.getStatus(),
    'kernel:configure': async (input) => {
      const status = deps.kernelRuntime.configure(input);
      deps.audit.record('kernel:configure', 'kernel', undefined, {
        source: status.source,
        available: status.available,
        fallbackPolicy: status.fallbackPolicy,
      });
      return status;
    },

    'kernelDistribution:status': async () => requireKernelDistribution().getStatus(),
    'kernelDistribution:install': async () => {
      const distribution = requireKernelDistribution();
      if (!deps.selectKernelPackage) {
        throw new ShadowEdgeError('E_INTERNAL', '当前环境不支持选择内核安装包');
      }
      const archivePath = await deps.selectKernelPackage();
      if (!archivePath) return { installed: false, status: distribution.getStatus() };
      await requireNoActiveProfiles();
      const status = distribution.install(archivePath);
      deps.audit.record('kernel:install', 'kernel', status.activeVersion ?? 'unknown');
      return { installed: true, status };
    },
    'kernelDistribution:activate': async ({ version }) => {
      await requireNoActiveProfiles();
      const status = requireKernelDistribution().activate(version);
      deps.audit.record('kernel:activate', 'kernel', version);
      return status;
    },

    'kernelUpdate:getState': async () => requireKernelUpdate().getState(),
    'kernelUpdate:check': async (input) => requireKernelUpdate().check(input?.channel),
    'kernelUpdate:download': async ({ releaseVersion }) => requireKernelUpdate().download(releaseVersion),
    'kernelUpdate:cancel': async () => requireKernelUpdate().cancel(),
    'kernelUpdate:installPending': async () => {
      const update = requireKernelUpdate();
      const state = await update.installPending();
      if (state.phase === 'installed') {
        deps.audit.record('kernel:install', 'kernel', undefined, {
          source: 'online-update', version: state.installedVersion ?? state.release?.releaseVersion ?? 'unknown',
        });
      }
      return state;
    },
    'kernelUpdate:retry': async ({ releaseVersion }) => requireKernelUpdate().download(releaseVersion),

    'proxy:list': async () => deps.proxyRepo.list(),
    'proxy:upsert': async (input) => {
      validateProxy(input);
      const existing = input.id ? deps.proxyRepo.get(input.id) : undefined;
      const saved = await deps.proxyRepo.upsert({
        ...input,
        // 即使调用方绕过 TypeScript 附带归属字段，也以主进程当前上下文和已有记录为准。
        workspaceId: existing?.workspaceId,
        orgId: existing?.orgId ?? 'local',
        label: input.label.trim(),
        host: input.host.trim(),
      });
      healthCache.invalidate(saved.id);
      deps.audit.record('proxy:upsert', 'proxy', saved.id, { label: saved.label });
      return saved;
    },
    'proxy:revealSecret': async (id) => {
      if (!deps.proxyRepo.get(id)) throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `代理 ${id} 不存在`);
      return deps.proxyRepo.reveal(id);
    },
    'proxy:delete': async (id) => {
      requireProfileProxy(id);
      const detachedProfileIds: Uuid[] = [];
      const detachedUpstreamProxyIds: Uuid[] = [];
      const removedRoutes: Array<{ profileId: Uuid; route: ProxyResourceRoute }> = [];
      let removedRouteCount = 0;
      deps.profileRepo.transaction(() => {
        const updatedAt = new Date().toISOString();
        for (const profile of deps.profileRepo.listAllIncludingDeleted()) {
          const detachment = detachProxyFromProfile(profile, id, updatedAt);
          if (!detachment.changed) continue;
          deps.profileRepo.save(detachment.profile);
          detachedProfileIds.push(profile.id);
          if (!detachment.backupExitRemoved) continue;
          const routes = deps.profileRepo.listProxyResourceRoutes(profile.id);
          removedRouteCount += deps.profileRepo.deleteAllProxyResourceRoutes(profile.id);
          for (const route of routes) removedRoutes.push({ profileId: profile.id, route });
        }
        for (const proxy of deps.proxyRepo.list()) {
          if (proxy.upstreamId === id) detachedUpstreamProxyIds.push(proxy.id);
        }
        deps.proxyRepo.clearUpstreamReferences(id);
        deps.proxyRepo.delete(id);
      });

      // 数据库已提交；运行中实例的路由清理失败不能把删除接口变成“看似未删除”。
      for (const { profileId, route } of removedRoutes) {
        try {
          kernel.removeProxyResourceRoute(profileId, route);
        } catch (error) {
          deps.logger.warn('删除代理后清理运行中固定分流失败', {
            profileId, host: route.host, error: String(error),
          });
        }
      }
      healthCache.invalidate(id);
      deps.audit.record('proxy:delete', 'proxy', id, {
        detachedProfileIds,
        detachedUpstreamProxyIds,
        removedResourceRouteCount: removedRouteCount,
      });
    },
    'proxy:deleteMany': async ({ proxyIds }) => {
      if (!Array.isArray(proxyIds) || proxyIds.some((id) => typeof id !== 'string' || !id)) {
        throw new ShadowEdgeError('E_PROXY_INVALID', '批量删除的代理列表无效');
      }
      const ids = [...new Set(proxyIds)];
      return settleSequential(ids, async (proxyId) => {
        await handlers['proxy:delete'](proxyId);
        return { proxyId };
      });
    },
    'proxy:check': async (id) => {
      // 手动点检查强制重探；同代理的并发调用仍共享一个在途请求。
      const health = await checkSavedProxy(id);
      deps.emit('proxy:health', health);
      return health;
    },
    'proxy:checkMany': async ({ proxyIds, mode }) => {
      if (!Array.isArray(proxyIds) || proxyIds.some((id) => typeof id !== 'string' || !id)) {
        throw new ShadowEdgeError('E_PROXY_INVALID', '批量检测的代理列表无效');
      }
      if (mode !== undefined && mode !== 'full' && mode !== 'latency') {
        throw new ShadowEdgeError('E_PROXY_INVALID', '检测模式无效');
      }
      const ids = [...new Set(proxyIds)];
      return settleConcurrent(ids, async (id) => {
        const health = await checkSavedProxy(id, undefined, mode);
        if (mode === 'latency') deps.emit('proxy:latency', health);
        else deps.emit('proxy:health', health);
        return health;
      }, 3);
    },
    'proxy:checkRoute': async ({ proxyId, upstreamId, upstreamIds, mode }) => {
      const chain = selectedUpstreamIds({ proxyUpstreamIds: upstreamIds, proxyUpstreamId: upstreamId });
      requireProfileRoute(proxyId, chain, '线路');
      if (mode !== undefined && mode !== 'full' && mode !== 'latency') {
        throw new ShadowEdgeError('E_PROXY_INVALID', '检测模式无效');
      }
      const health = await checkSavedProxy(proxyId, chain, mode);
      // 带前置的结果属于特定环境链路，不能覆盖代理库中该出口的独立检测状态。
      if (chain.length === 0) {
        if (mode === 'latency') deps.emit('proxy:latency', health);
        else deps.emit('proxy:health', health);
      }
      return health;
    },
    'proxy:checkDraft': async (input) => {
      validateProxy(input);
      if (input.provider === 'clash-verge') {
        throw new ShadowEdgeError('E_PROXY_INVALID', 'Clash Verge 节点请添加后再检测');
      }
      const existing = deps.proxyRepo.get(input.id);
      const password = input.password === undefined && existing
        ? deps.proxyRepo.reveal(input.id)
        : input.password;
      const { password: _password, ...credential } = input;
      try {
        return await proxyManager.check({
          ...credential,
          orgId: existing?.orgId ?? 'local',
          workspaceId: existing?.workspaceId,
        }, password, { fallbackUpstream: resolveLocalUpstream() });
      } catch (error) {
        if (isShadowEdgeError(error) && error.code === 'E_PROXY_UNREACHABLE') {
          return {
            proxyId: input.id,
            checkedAt: new Date().toISOString(),
            reachable: false,
            error: error.message,
          };
        }
        throw error;
      }
    },
    'proxy:importBulk': async ({ text, format }) => {
      const parsed = proxyManager.importBulk(text, format);
      const saved: typeof parsed = [];
      for (const item of parsed) saved.push(await handlers['proxy:upsert'](item));
      deps.audit.record('proxy:importBulk', 'proxy', undefined, { count: saved.length });
      return saved;
    },

    'clashVerge:listNodes': async () => {
      if (!deps.mihomoRoutes) {
        throw new ShadowEdgeError('E_PROXY_PROVIDER_UNAVAILABLE', 'Clash Verge 路由服务未启用', { retryable: true });
      }
      return deps.mihomoRoutes.listNodes();
    },
    'clashVerge:selectNode': async (nodeName) => {
      if (!deps.mihomoRoutes) {
        throw new ShadowEdgeError('E_PROXY_PROVIDER_UNAVAILABLE', 'Clash Verge 路由服务未启用', { retryable: true });
      }
      if (typeof nodeName !== 'string' || !nodeName.trim() || nodeName.length > 512) {
        throw new ShadowEdgeError('E_PROXY_INVALID', 'Clash Verge 节点名称无效');
      }
      const node = (await deps.mihomoRoutes.listNodes()).find((item) => item.name === nodeName);
      if (!node) throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `Clash Verge 节点「${nodeName}」已不存在`);
      const credential = clashVergeCredential(node);
      // 迁移为随机 UUID 后仍按提供方和节点名更新同一条记录，而不是再次新建。
      const existing = deps.proxyRepo.list().find((proxy) =>
        proxy.provider === 'clash-verge' && proxy.externalRef === nodeName);
      const saved = await deps.proxyRepo.upsert({ ...credential, id: existing?.id ?? randomUUID() });
      healthCache.invalidate(saved.id);
      deps.audit.record('proxy:clash-verge-select', 'proxy', saved.id, { label: saved.label });
      return saved;
    },

    'account:listWorkspace': async () => deps.accountRepo.listWorkspace(),
    'account:list': async (profileId) => {
      requireProfile(profileId);
      return deps.accountRepo.list(profileId);
    },
    'account:listDeleted': async (profileId) => {
      requireProfile(profileId);
      return deps.accountRepo.listDeleted(profileId);
    },
    'account:upsert': async (input) => {
      requireProfile(input.profileId);
      if (input.id) requireAccount(input.id);
      const saved = deps.accountRepo.upsert(input);
      deps.audit.record('account:upsert', 'account', saved.id, {
        profileId: saved.profileId,
        origin: saved.origin,
      });
      return saved;
    },
    'account:delete': async (id) => {
      const account = requireAccount(id);
      deps.accountRepo.delete(id);
      await passkeys.reloadProfile(account.profileId);
      deps.audit.record('account:delete', 'account', id);
    },
    'account:restore': async (id) => {
      const deleted = deps.accountRepo.listAllDeleted().find((account) => account.id === id);
      if (!deleted) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '回收站中不存在该账号凭据');
      requireProfile(deleted.profileId);
      const restored = deps.accountRepo.restore(id);
      await passkeys.reloadProfile(restored.profileId);
      deps.audit.record('account:restore', 'account', id, { profileId: restored.profileId });
      return restored;
    },
    'account:deletePermanently': async (id) => {
      const account = deps.accountRepo.listAllDeleted().find((item) => item.id === id);
      if (!account) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '回收站中不存在该账号凭据');
      requireProfile(account.profileId);
      deps.accountRepo.deletePermanently(id);
      await passkeys.reloadProfile(account.profileId);
      deps.audit.record('account:deletePermanently', 'account', id);
    },
    'account:autofill': async (input) => {
      const account = requireAccount(input.id);
      requireProfile(account.profileId);
      const result = await autofillAccount({ accountRepo: deps.accountRepo, kernel }, input);
      // 只记录填充完成，不把点击提交或填充字段宣称为平台登录成功。
      deps.accountRepo.markAutofilled(result.credentialId);
      deps.audit.record('account:autofill', 'account', result.credentialId, {
        profileId: result.profileId,
        origin: result.origin,
        submitted: result.submitted,
        secondFactorFilled: result.secondFactorFilled,
      });
      return result;
    },
    'passkey:list': async (accountId) => {
      requireAccount(accountId);
      return deps.accountRepo.passkeys.list(accountId);
    },
    'passkey:register': async ({ accountId }) => {
      const account = requireAccount(accountId);
      if (!kernel.isActive(account.profileId) || !kernel.supportsAutomationContext(account.profileId)) {
        throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '请先启动所属环境并打开账号对应的网站');
      }
      await passkeys.attachProfile(account.profileId, kernel.getAutomationContext(account.profileId));
      return passkeys.register(account);
    },
    'passkey:cancelRegistration': async ({ accountId }) => {
      requireAccount(accountId);
      passkeys.cancelRegistration(accountId);
    },
    'passkey:delete': async ({ id }) => {
      const credential = deps.accountRepo.passkeys.get(id);
      if (!credential) throw new ShadowEdgeError('E_PASSKEY_NOT_FOUND', 'Passkey 不存在或已删除');
      requireAccount(credential.accountId);
      const deleted = await passkeys.deleteCredential(id);
      deps.audit.record('passkey:delete', 'account', deleted.accountId, {
        profileId: deleted.profileId,
        rpId: deleted.rpId,
      });
    },

    'rpa:list': async () => deps.rpaRepo.listWorkflows(),
    'rpa:save': async (input) => {
      if (!input.name.trim()) {
        throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '工作流名称不能为空');
      }
      const validation = validateGraph(input.graph);
      if (!validation.valid) {
        throw new ShadowEdgeError('E_RPA_INVALID_GRAPH', 'RPA 工作流图无效', {
          details: { errors: validation.errors },
        });
      }
      const existing = input.id ? deps.rpaRepo.getWorkflow(input.id) : undefined;
      const workflow: RpaWorkflow = {
        id: input.id ?? randomUUID() as Uuid,
        workspaceId: existing?.workspaceId,
        orgId: existing?.orgId ?? 'local',
        name: input.name.trim(),
        version: existing ? existing.version + 1 : 1,
        graph: input.graph,
        inputsSchema: input.inputsSchema,
        createdBy: existing?.createdBy ?? 'local-user',
        updatedAt: new Date().toISOString(),
      };
      deps.rpaRepo.saveWorkflow(workflow);
      deps.audit.record('rpa:save', 'rpa', workflow.id, { version: workflow.version });
      return workflow;
    },
    'rpa:delete': async (id) => {
      requireWorkflow(id);
      deps.rpaRepo.deleteWorkflow(id);
      deps.audit.record('rpa:delete', 'rpa', id);
    },
    'rpa:run': async ({ workflowId, profileIds, inputs }) => {
      const workflow = requireWorkflow(workflowId);
      return runRpaWorkflow(workflow, profileIds, inputs);
    },
    'rpa:startRecording': async ({ profileId, startUrl }) => {
      requireProfile(profileId);
      if (rpaEngine.isProfileActive(profileId)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', `环境 ${profileId} 正在执行 RPA，不能同时录制`);
      }
      const state = await rpaRecorder.start(profileId, startUrl);
      deps.audit.record('rpa:recording:start', 'rpa', profileId);
      return state;
    },
    'rpa:stopRecording': async (profileId) => {
      const result = await rpaRecorder.stop(profileId);
      deps.audit.record('rpa:recording:stop', 'rpa', profileId, {
        ignoredPasswordFields: result.ignoredPasswordFields,
        droppedActions: result.droppedActions,
      });
      return result;
    },
    'rpa:setSchedule': async (input) => {
      requireWorkflow(input.workflowId);
      for (const profileId of input.profileIds) requireProfile(profileId);
      if (input.inputs !== undefined &&
        (typeof input.inputs !== 'object' || input.inputs === null || Array.isArray(input.inputs))) {
        throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '定时输入参数必须是 JSON 对象');
      }
      const schedule = rpaScheduler.configure(input);
      deps.audit.record('rpa:schedule:save', 'rpa', input.workflowId, {
        enabled: schedule.enabled,
        intervalMinutes: schedule.intervalMinutes,
        profileCount: schedule.profileIds.length,
      });
      return schedule;
    },
    'rpa:listSchedules': async () => deps.rpaRepo.listSchedules(),
    'rpa:get': async (runId) => {
      const persisted = requireRun(runId);
      return rpaEngine.getRun(runId) ?? persisted;
    },
    'rpa:listRuns': async (input) => {
      const limit = Math.max(1, Math.min(input?.limit ?? 100, 200));
      return deps.rpaRepo.listRuns(limit);
    },
    'rpa:cancel': async (runId) => {
      requireRun(runId);
      return rpaEngine.cancel(runId);
    },
    'rpa:openArtifact': async ({ runId, uri }) => {
      const persisted = requireRun(runId);
      const run = rpaEngine.getRun(runId) ?? persisted;
      const path = resolve(uri);
      const runRoot = resolve(artifactsRoot, runId);
      const belongsToRun = run.artifacts.some((artifact) => resolve(artifact.uri) === path);
      if (!belongsToRun || !path.startsWith(runRoot + sep)) {
        throw new ShadowEdgeError('E_PERMISSION_DENIED', '产物路径不属于本次 RPA 运行');
      }
      if (!deps.openArtifact) {
        throw new ShadowEdgeError('E_INTERNAL', '当前环境不支持打开本地产物');
      }
      await deps.openArtifact(path);
    },

    'lankunAgent:getStatus': async () => lankunAgent.getStatus(),
    'lankunAgent:setEnabled': async (input) => {
      if (typeof input?.enabled !== 'boolean') {
        throw new ShadowEdgeError('E_INVALID_INPUT', '助手开关参数无效');
      }
      return lankunAgent.setEnabled(input.enabled);
    },
    'lankunAgent:enroll': async (input) => {
      if (!input || typeof input.apiBase !== 'string' || typeof input.code !== 'string') {
        throw new ShadowEdgeError('E_INVALID_INPUT', '配对地址和配对码不能为空');
      }
      return lankunAgent.enroll(input);
    },
    'lankunAgent:setAcceptingJobs': async (input) => {
      if (typeof input?.accepting !== 'boolean') {
        throw new ShadowEdgeError('E_INVALID_INPUT', '领取状态参数无效');
      }
      return lankunAgent.setAcceptingJobs(input.accepting);
    },
    'lankunAgent:unbind': async () => lankunAgent.unbind(),

    'storeGovernance:get': async (profileId) =>
      authClient().authorized(`/v1/profiles/${encodeURIComponent(profileId)}/governance`),
    'storeGovernance:save': async (input) =>
      authClient().authorized(`/v1/profiles/${encodeURIComponent(input.profileId)}/governance`, {
        method: 'PUT',
        body: {
          accountProtection: input.accountProtection,
          maxConcurrentUsers: input.maxConcurrentUsers,
        },
      }),
    'additionalAccount:list': async (profileId) => {
      const res = await authClient().authorized<{ accounts: Awaited<ReturnType<Handlers['additionalAccount:list']>> }>(
        `/v1/profiles/${encodeURIComponent(profileId)}/additional-accounts`,
      );
      return res.accounts ?? [];
    },
    'additionalAccount:upsert': async (input) =>
      authClient().authorized(`/v1/profiles/${encodeURIComponent(input.profileId)}/additional-accounts`, {
        method: 'POST',
        body: input,
      }),
    'additionalAccount:delete': async (input) => {
      await authClient().authorized(
        `/v1/profiles/${encodeURIComponent(input.profileId)}/additional-accounts/${encodeURIComponent(input.accountId)}`,
        { method: 'DELETE' },
      );
    },
    'proxy:listBoundProfiles': async (proxyId) =>
      authClient().authorized(`/v1/proxies/${encodeURIComponent(proxyId)}/profiles`),
    'proxy:bindProfiles': async (input) =>
      authClient().authorized(`/v1/proxies/${encodeURIComponent(input.proxyId)}/bind-profiles`, {
        method: 'POST',
        body: {
          profileIds: input.profileIds,
          acknowledgeRisk: Boolean(input.acknowledgeRisk),
        },
      }),
    'storeGrant:listByProfile': async (profileId) => {
      const res = await authClient().authorized<{ grants: Awaited<ReturnType<Handlers['storeGrant:listByProfile']>> }>(
        `/v1/profiles/${encodeURIComponent(profileId)}/grants`,
      );
      return res.grants ?? [];
    },
    'storeGrant:grantMembers': async (input) => {
      const res = await authClient().authorized<{ grants: Awaited<ReturnType<Handlers['storeGrant:grantMembers']>> }>(
        `/v1/profiles/${encodeURIComponent(input.profileId)}/grants`,
        {
          method: 'POST',
          body: {
            userIds: input.userIds,
            includeAdditionalAccounts: input.includeAdditionalAccounts,
          },
        },
      );
      return res.grants ?? [];
    },
    'storeGrant:listByMember': async (userId) => {
      const res = await authClient().authorized<{ grants: Awaited<ReturnType<Handlers['storeGrant:listByMember']>> }>(
        `/v1/members/${encodeURIComponent(userId)}/grants`,
      );
      return res.grants ?? [];
    },
    'storeGrant:grantProfiles': async (input) => {
      const res = await authClient().authorized<{ grants: Awaited<ReturnType<Handlers['storeGrant:grantProfiles']>> }>(
        `/v1/members/${encodeURIComponent(input.userId)}/grants`,
        {
          method: 'POST',
          body: {
            profileIds: input.profileIds,
            includeAdditionalAccounts: input.includeAdditionalAccounts,
          },
        },
      );
      return res.grants ?? [];
    },
    'profile:getBatchImportTemplate': async () =>
      '\ufeff所属平台(必填),站点(如US/UK),店铺名称(必填),登录账号,登录密码,二步验证密钥(TOTP),账号保护(true/false),绑定代理ID,授权成员UserID(分号分隔),同时访问人数限制\n'
      + 'tiktok,UK,英国POP-1号店,seller@example.com,,JBSWY3DPEHPK3PXP,true,,,1\n',
    'profile:validateBatchImport': async (input) =>
      authClient().authorized('/v1/profiles/batch-import/validate', {
        method: 'POST',
        body: { rows: input.rows },
      }),
    'profile:commitBatchImport': async (input) =>
      authClient().authorized('/v1/profiles/batch-import/commit', {
        method: 'POST',
        body: { rows: input.rows },
      }),
    'profile:importCookies': async (input) => {
      const profile = requireProfile(input.profileId);
      const { cookies, skipped } = normalizeImportedCookies(input.cookiesJson);
      const existing = deps.storageStateRepo.reveal(profile.id);
      const mode = input.mode === 'replace' ? 'replace' : 'merge';
      const nextState = mode === 'replace'
        ? replaceStorageCookies(existing, cookies)
        : mergeStorageCookies(existing, cookies);
      if (kernel.isActive(profile.id) && kernel.supportsAutomationContext(profile.id)) {
        const context = kernel.getAutomationContext(profile.id);
        if (mode === 'replace') await context.clearCookies();
        if (cookies.length > 0) await context.addCookies(cookies);
      }
      deps.storageStateRepo.save(profile.id, nextState);
      deps.storageStateRepo.checkpoint(profile.id, nextState, 'manual');
      deps.audit.record('profile:import-cookies', 'profile', profile.id, {
        mode,
        importedCount: cookies.length,
        skippedCount: skipped,
      });
      return {
        importedCount: cookies.length,
        skippedCount: skipped,
        totalCookies: nextState.cookies.length,
      };
    },
    'profile:exportCookies': async (profileId) => {
      const profile = requireProfile(profileId);
      const cookies = kernel.isActive(profileId) && kernel.supportsAutomationContext(profileId)
        ? await kernel.getAutomationContext(profileId).cookies()
        : deps.storageStateRepo.reveal(profile.id)?.cookies ?? [];
      deps.audit.record('profile:export-cookies', 'profile', profile.id, {
        cookieCount: cookies.length,
      });
      return {
        profileId: profile.id,
        cookieCount: cookies.length,
        cookiesJson: serializeProfileCookies(cookies),
      };
    },
    'profile:clearCookies': async (profileId) => {
      const profile = requireProfile(profileId);
      const existing = deps.storageStateRepo.reveal(profile.id);
      let clearedCookies = existing?.cookies.length ?? 0;
      if (kernel.isActive(profileId) && kernel.supportsAutomationContext(profileId)) {
        const context = kernel.getAutomationContext(profileId);
        const liveCookies = await context.cookies();
        clearedCookies = Math.max(clearedCookies, liveCookies.length);
        await context.clearCookies();
      } else {
        clearProfileLocalCookieFiles(
          assertManagedProfileDir(profilesDir, profile.storage.userDataDir, profile.id),
        );
      }
      const nextState = buildEmptyCookieState(existing);
      deps.storageStateRepo.save(profile.id, nextState);
      deps.storageStateRepo.checkpoint(profile.id, nextState, 'manual');
      deps.audit.record('profile:clear-cookies', 'profile', profile.id, {
        clearedCookies,
      });
      return { profileId: profile.id, clearedCookies };
    },
    'profile:clearSiteData': async (input) => {
      const profile = requireProfile(input.profileId);
      const existing = deps.storageStateRepo.reveal(profile.id);
      if (kernel.isActive(profile.id) && kernel.supportsAutomationContext(profile.id)) {
        const context = kernel.getAutomationContext(profile.id);
        const { result, normalizedDomains, normalizedOrigins, types } = await clearContextSiteData(
          context,
          input,
        );
        const pruned = pruneStorageStateForSite(existing, normalizedDomains, normalizedOrigins, types);
        if (pruned) {
          deps.storageStateRepo.save(profile.id, pruned);
          deps.storageStateRepo.checkpoint(profile.id, pruned, 'manual');
        }
        deps.audit.record('profile:clear-site-data', 'profile', profile.id, {
          clearedCookies: result.clearedCookies,
          clearedOrigins: result.clearedOrigins,
          cookieDomains: normalizedDomains,
        });
        return result;
      }
      const types = input.types && input.types.length > 0
        ? [...new Set(input.types)]
        : (['cookies', 'storage', 'serviceWorkers'] as const);
      const normalizedOrigins = [...new Set((input.origins ?? []).map(normalizeHttpOrigin))];
      const domainSet = new Set<string>((input.cookieDomains ?? []).map(normalizeCookieDomain));
      if (domainSet.size === 0 && types.includes('cookies')) {
        for (const origin of normalizedOrigins) {
          domainSet.add(new URL(origin).hostname.toLowerCase());
        }
      }
      const normalizedDomains = [...domainSet];
      if (normalizedDomains.length === 0 && normalizedOrigins.length === 0) {
        throw new ShadowEdgeError('E_INVALID_INPUT', '请至少指定一个要清理的站点域名或 Origin');
      }
      const beforeCookies = existing?.cookies.length ?? 0;
      const pruned = pruneStorageStateForSite(existing, normalizedDomains, normalizedOrigins, types);
      const clearedCookies = pruned ? Math.max(0, beforeCookies - pruned.cookies.length) : 0;
      if (pruned) {
        deps.storageStateRepo.save(profile.id, pruned);
        deps.storageStateRepo.checkpoint(profile.id, pruned, 'manual');
      }
      deps.audit.record('profile:clear-site-data', 'profile', profile.id, {
        clearedCookies,
        clearedOrigins: normalizedOrigins,
        cookieDomains: normalizedDomains,
        offlineOnly: true,
      });
      return {
        profileId: profile.id,
        clearedCookies,
        clearedOrigins: normalizedOrigins,
      };
    },
    'profile:openUrl': async (input) => {
      const profile = requireProfile(input.profileId);
      if (!kernel.isActive(profile.id) || !kernel.supportsAutomationContext(profile.id)) {
        throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '该环境当前未运行，无法打开页面');
      }
      const context = kernel.getAutomationContext(profile.id);
      const result = await openProfileUrl(context, input);
      deps.audit.record('profile:open-url', 'profile', profile.id, {
        origin: new URL(result.url).origin,
        reusedTab: result.reusedTab,
      });
      return result;
    },
    'profile:clearCache': async (input) => {
      const profile = requireProfile(input.profileId);
      if (input.scope !== 'all' && input.scope !== 'http' && input.scope !== 'site-data') {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '无效的缓存清理范围');
      }
      if (kernel.isActive(profile.id)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止环境，再清空窗口缓存');
      }
      const clearedEntries = clearProfileCacheDirectories(
        assertManagedProfileDir(profilesDir, profile.storage.userDataDir, profile.id),
        input.scope,
      );
      if (input.scope === 'all' || input.scope === 'site-data') {
        const existing = deps.storageStateRepo.reveal(profile.id);
        if (existing) {
          const preserved = {
            cookies: existing.cookies,
            origins: [],
            ...(existing.openTabs ? { openTabs: existing.openTabs } : {}),
            ...(existing.history ? { history: existing.history } : {}),
          };
          deps.storageStateRepo.save(profile.id, preserved);
        }
      }
      deps.audit.record('profile:clear-cache', 'profile', profile.id, {
        scope: input.scope,
        clearedEntries,
      });
      return { profileId: profile.id, scope: input.scope, clearedEntries };
    },
    'profile:clone': async (input) => {
      const source = requireProfile(input.profileId);
      const count = input.count ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '克隆数量必须为 1–20 的整数');
      }
      // 克隆环境不复用托管独享 IP，按自定义环境创建并校验自定义额度。
      assertCustomProfileQuota(count);
      const cloned: BrowserProfile[] = [];
      for (let index = 0; index < count; index += 1) {
        const created = await handlers['profile:create']({
          name: resolveCloneName(source.name, index, count, input.name),
          appearance: source.appearance,
          platformTag: source.platformTag,
          platformSiteId: source.platformSiteId,
          groupId: source.groupId,
          tags: [...source.tags],
          proxyId: source.provisioningMode === 'managed' ? DIRECT_PROXY_ID : (source.proxyId ?? DIRECT_PROXY_ID),
          proxyUpstreamIds: source.provisioningMode === 'managed' ? [] : getProfileUpstreamIds(source),
          backupProxyId: source.provisioningMode === 'managed' ? '' : (source.backupProxyId ?? ''),
          backupProxyUpstreamIds: source.provisioningMode === 'managed' ? [] : getBackupUpstreamIds(source),
          proxyFailover: source.provisioningMode === 'managed' ? undefined : source.proxyFailover,
          startupUrls: [...source.startupUrls],
          notes: source.notes,
          allowMultiOpen: source.allowMultiOpen ?? true,
          provisioningMode: 'custom',
          platform: source.fingerprint.platform,
          fingerprintSeed: randomUUID(),
        });
        cloned.push(created);
      }
      deps.audit.record('profile:clone', 'profile', source.id, {
        count,
        clonedIds: cloned.map((item) => item.id),
      });
      return { profiles: cloned };
    },
    'profile:transfer': async (input) => {
      const profile = requireProfile(input.profileId);
      const toUserId = input.toUserId.trim();
      if (!toUserId || toUserId.length > 120) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '请提供有效的目标成员 ID');
      }
      if (kernel.isActive(profile.id)) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '环境仍在运行，请先停止后再转移');
      }
      const updated = deps.profileRepo.transferOwner(profile.id, toUserId, new Date().toISOString());
      if (!updated) {
        throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', `环境 ${profile.id} 不存在`);
      }
      deps.audit.record('profile:transfer', 'profile', profile.id, {
        fromUserId: profile.ownerId,
        toUserId,
      });
      return updated;
    },

    'securityPolicy:get': async () => authClient().authorized('/v1/security/policy'),
    'securityPolicy:save': async (input) =>
      authClient().authorized('/v1/security/policy', { method: 'PUT', body: input }),
    'deviceApproval:list': async () => {
      const res = await authClient().authorized<{ approvals: Awaited<ReturnType<Handlers['deviceApproval:list']>> }>('/v1/security/device-approvals');
      return res.approvals ?? [];
    },
    'deviceApproval:decide': async (input) => {
      await authClient().authorized(`/v1/security/device-approvals/${encodeURIComponent(input.approvalId)}/decide`, {
        method: 'POST',
        body: { decision: input.decision },
      });
    },
    'member:handover': async (input) =>
      authClient().authorized(`/v1/members/${encodeURIComponent(input.fromUserId)}/handover`, {
        method: 'POST',
        body: { toUserId: input.toUserId },
      }),
    'teamBookmark:list': async () => {
      const res = await authClient().authorized<{ bookmarks: Awaited<ReturnType<Handlers['teamBookmark:list']>> }>('/v1/team/bookmarks');
      return res.bookmarks ?? [];
    },
    'teamBookmark:save': async (input) =>
      authClient().authorized('/v1/team/bookmarks', { method: 'POST', body: input }),
    'teamBookmark:delete': async (bookmarkId) => {
      await authClient().authorized(`/v1/team/bookmarks/${encodeURIComponent(bookmarkId)}`, { method: 'DELETE' });
    },
    'teamExtension:list': async () => {
      const res = await authClient().authorized<{ extensions: Awaited<ReturnType<Handlers['teamExtension:list']>> }>('/v1/team/extensions');
      return res.extensions ?? [];
    },
    'teamExtension:save': async (input) =>
      authClient().authorized('/v1/team/extensions', { method: 'POST', body: input }),
    'teamExtension:delete': async (extensionId) => {
      await authClient().authorized(`/v1/team/extensions/${encodeURIComponent(extensionId)}`, { method: 'DELETE' });
    },
    'profileLock:get': async (profileId) =>
      authClient().authorized(`/v1/profiles/${encodeURIComponent(profileId)}/lock`),
    'profileLock:set': async (input) =>
      authClient().authorized(`/v1/profiles/${encodeURIComponent(input.profileId)}/lock`, {
        method: 'PUT',
        body: { locked: input.locked, reason: input.reason },
      }),
    'tempGrant:list': async (profileId) => {
      const res = await authClient().authorized<{ tempGrants: Awaited<ReturnType<Handlers['tempGrant:list']>> }>(
        `/v1/profiles/${encodeURIComponent(profileId)}/temp-grants`,
      );
      return res.tempGrants ?? [];
    },
    'tempGrant:create': async (input) =>
      authClient().authorized(`/v1/profiles/${encodeURIComponent(input.profileId)}/temp-grants`, {
        method: 'POST',
        body: { userId: input.userId, reason: input.reason, durationMinutes: input.durationMinutes },
      }),
    'profile:listProxyHistory': async (profileId) => {
      const res = await authClient().authorized<{ history: Awaited<ReturnType<Handlers['profile:listProxyHistory']>> }>(
        `/v1/profiles/${encodeURIComponent(profileId)}/proxy-history`,
      );
      return res.history ?? [];
    },
    'deviceMarket:catalog': async (input) => {
      const query = input?.platform ? { platform: input.platform } : undefined;
      const res = await authClient().authorized<{ catalog: Awaited<ReturnType<Handlers['deviceMarket:catalog']>> }>(
        '/v1/device-market/catalog',
        { query },
      );
      return res.catalog ?? [];
    },
    'deviceMarket:listOrders': async () => {
      const res = await authClient().authorized<{ orders: Awaited<ReturnType<Handlers['deviceMarket:listOrders']>> }>('/v1/device-market/orders');
      return res.orders ?? [];
    },
    'deviceMarket:purchase': async (input) =>
      authClient().authorized('/v1/device-market/orders', { method: 'POST', body: input }),
    'deviceMarket:renewProxy': async (input) =>
      authClient().authorized(`/v1/device-market/proxies/${encodeURIComponent(input.proxyId)}/renew`, {
        method: 'POST',
        body: { months: input.months },
      }),

    'app:exportDiagnostics': async () => {
      const generatedAt = new Date().toISOString();
      const kernelStatus = deps.kernelRuntime.getStatus();
      const profiles = deps.profileRepo.list();
      const proxies = deps.proxyRepo.list();
      const recentAudit = deps.audit.list({ limit: 50 });
      const payload = {
        generatedAt,
        appVersion: '0.1.0',
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        kernel: {
          available: kernelStatus.available,
          source: kernelStatus.source,
          executablePath: undefined,
        },
        counts: {
          profiles: profiles.length,
          proxies: proxies.length,
          recentAuditEvents: recentAudit.length,
        },
        proxies: proxies.map((px) => ({
          id: px.id,
          label: px.label,
          protocol: px.protocol,
          port: px.port,
          hasUsername: Boolean(px.username),
        })),
        recentAudit,
      };
      return {
        generatedAt,
        platform: process.platform,
        arch: process.arch,
        appVersion: '0.1.0',
        kernelAvailable: kernelStatus.available,
        profileCount: profiles.length,
        proxyCount: proxies.length,
        recentAuditCount: recentAudit.length,
        jsonContent: JSON.stringify(payload, null, 2),
      };
    },
    'app:uploadDiagnostics': async (input) => {
      const diag = await handlers['app:exportDiagnostics'](undefined);
      const parsedPayload = JSON.parse(diag.jsonContent) as Record<string, unknown>;
      const logCandidate = join(dirname(profilesDir), 'logs', 'electron.log');
      let redactedLogTail = '';
      if (existsSync(logCandidate)) {
        try {
          redactedLogTail = redactDiagnosticText(readFileSync(logCandidate, 'utf8'), 200);
        } catch {
          redactedLogTail = '';
        }
      }
      const uploadPayload = {
        ...parsedPayload,
        redactedLogTail,
      };
      const res = await authClient().authorized<{ ticketCode: string; expiresAt: string; sizeBytes: number }>(
        '/v1/diagnostics/reports',
        {
          method: 'POST',
          body: {
            appVersion: diag.appVersion,
            platform: diag.platform,
            userNote: (input?.userNote ?? '').trim(),
            payload: uploadPayload,
          },
        },
      );
      return {
        ticketCode: res.ticketCode,
        expiresAt: res.expiresAt,
        sizeBytes: res.sizeBytes,
      };
    },

    'app:info': async () => ({ version: '0.1.0', platform: process.platform }),
  };
  // 重启恢复的到期任务必须等 handlers 完整可调用后再启动调度器。
  deps.onRpaScheduler?.(rpaScheduler);
  deps.onLankunAgent?.(lankunAgent);
  return withAutomaticSync(handlers, () => deps.personalSync?.notifyLocalChange());
}

const SYNCED_MUTATION_CHANNELS: ReadonlySet<IpcChannel> = new Set<IpcChannel>([
  'profileGroup:save', 'profileGroup:delete',
  'profile:create', 'profile:createMany', 'profile:update', 'profile:updateMany', 'profile:reorder',
  'profile:prepareKernelUpgrade', 'profile:commitKernelUpgrade',
  'profile:delete', 'profile:restore', 'profile:deletePermanent', 'profile:switchSite', 'profile:import',
  'profile:upsertProxyResourceRoute', 'profile:deleteProxyResourceRoute',
  'workspace:restoreBackup',
  'proxy:upsert', 'proxy:delete', 'proxy:deleteMany', 'proxy:importBulk', 'clashVerge:selectNode',
  'account:upsert', 'account:delete', 'account:restore', 'account:deletePermanently',
  'rpa:save', 'rpa:delete', 'rpa:setSchedule',
]);

/** 只在配置类 IPC 成功返回后触发后台同步；查询、健康检查和运行时状态不触发。 */
export function withAutomaticSync<T extends object>(handlers: T, notify: () => void): T {
  return new Proxy(handlers, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function' || typeof property !== 'string' ||
        !SYNCED_MUTATION_CHANNELS.has(property as IpcChannel)) return value;
      return async (input: unknown): Promise<unknown> => {
        const result = await Reflect.apply(value, target, [input]);
        notify();
        return result;
      };
    },
  });
}
