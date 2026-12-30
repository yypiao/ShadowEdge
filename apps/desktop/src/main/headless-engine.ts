import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  createConsoleLogger,
  ShadowEdgeError,
  type LocalBridgeEventName,
  type LocalBridgeEvents,
  type LocalBridgeShellKind,
  type Logger,
} from '@shadowedge/core';
import type { BrowserKernel } from '@shadowedge/kernel';
import {
  MihomoRouteManager,
  defaultClashVergeConfigPath,
  defaultMihomoBinaryPath,
} from '@shadowedge/proxy';
import { createDesktopKernel, createHandlers, type HandlerDeps, type Handlers } from './handlers.js';
import { openDatabase, type ShadowEdgeDb } from './services/db.js';
import { loadKeyring } from './services/keyring.js';
import { ProfileRepository } from './services/profile-repository.js';
import { ProxyRepository } from './services/proxy-repository.js';
import { AccountRepository } from './services/account-repository.js';
import { AuditLog, SessionRepository } from './services/local-records.js';
import { KernelRuntimeService, type BundledKernelRuntime } from './services/kernel-runtime.js';
import { KernelDistributionService } from './services/kernel-distribution.js';
import { KernelReleaseClient } from './services/kernel-release-client.js';
import { KernelUpdateService } from './services/kernel-update-service.js';
import { RpaRepository } from './services/rpa-repository.js';
import { RpaBridgeServer } from './services/rpa-bridge-server.js';
import { StorageStateRepository } from './services/storage-state-repository.js';
import { GroupRepository } from './services/group-repository.js';
import { migrateProfileDirectories } from './services/profile-directory.js';
import { recoverWorkspaceBackupDirectories } from './services/workspace-backup.js';
import { SecureJsonStore } from './services/secure-store.js';
import { AuthClient, type AuthFetch } from './services/auth-client.js';
import { WorkspaceKeys } from './services/workspace-keys.js';
import { ConfigurationTransfer } from './services/configuration-transfer.js';
import { PersonalSyncService } from './services/personal-sync.js';
import { normalizeProxyIds } from './services/resource-identity.js';
import { ProfileStateSyncService } from './services/profile-state-sync.js';
import {
  LocalBridgeRuntime,
  type BridgeFetch,
  type LocalBridgeHandlers,
} from './services/local-bridge-runtime.js';

export type BridgeEventListener = <E extends LocalBridgeEventName>(
  event: E,
  payload: LocalBridgeEvents[E],
) => void;

export interface HeadlessEngineOptions {
  dataDir?: string;
  downloadsDir?: string;
  appVersion?: string;
  shellKind?: LocalBridgeShellKind;
  logger?: Logger;
  fetchImpl?: BridgeFetch;
  bundledKernel?: BundledKernelRuntime;
  enableRpaBridge?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface HeadlessEngine {
  readonly dataDir: string;
  readonly deviceId: string;
  readonly localBridge: LocalBridgeRuntime;
  readonly bridgeHandlers: LocalBridgeHandlers;
  readonly handlers: Handlers;
  readonly kernel: BrowserKernel;
  readonly kernelRuntime: KernelRuntimeService;
  readonly kernelDistribution: KernelDistributionService;
  subscribeBridgeEvent(listener: BridgeEventListener): () => void;
  getActiveCount(): number;
  shutdown(): Promise<void>;
}

/**
 * 解析无 Electron 环境下的默认本机数据目录，与 Electron 阶段保持同一目录，
 * 确保历史 shadowedge.db、kernel-runtime.json 与本地缓存无缝沿用。
 */
export function resolveDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.SHADOWEDGE_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);
  const home = homedir();
  if (process.platform === 'darwin') {
    const devDir = join(home, 'Library', 'Application Support', '@shadowedge', 'desktop');
    const prodDir = join(home, 'Library', 'Application Support', 'ShadowEdge');
    return existsSync(prodDir) && !existsSync(devDir) ? prodDir : devDir;
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const devDir = join(appData, '@shadowedge', 'desktop');
    const prodDir = join(appData, 'ShadowEdge');
    return existsSync(prodDir) && !existsSync(devDir) ? prodDir : devDir;
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(configHome, '@shadowedge', 'desktop');
}

export function resolveDefaultDownloadsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHADOWEDGE_DOWNLOADS_DIR?.trim()) {
    return resolve(env.SHADOWEDGE_DOWNLOADS_DIR.trim());
  }
  return join(homedir(), 'Downloads', 'Tonghulu');
}

function openNativePath(targetPath: string, revealFile = false): Promise<void> {
  return new Promise((resolveDone, reject) => {
    let command: string;
    let args: string[];
    if (process.platform === 'darwin') {
      command = '/usr/bin/open';
      args = revealFile ? ['-R', targetPath] : [targetPath];
    } else if (process.platform === 'win32') {
      command = revealFile ? 'explorer.exe' : 'cmd.exe';
      args = revealFile ? [`/select,${targetPath}`] : ['/c', 'start', '', targetPath];
    } else {
      command = 'xdg-open';
      args = [revealFile ? dirname(targetPath) : targetPath];
    }
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.once('error', (err) => reject(new ShadowEdgeError('E_INTERNAL', `无法打开本地路径: ${err.message}`)));
    child.unref();
    resolveDone();
  });
}

function ensureMetaId(handle: ShadowEdgeDb, key: string): string {
  const existing = handle.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as
    | { value?: string }
    | undefined;
  if (typeof existing?.value === 'string' && existing.value) return existing.value;
  const value = randomUUID();
  handle.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run(key, value);
  return value;
}

/**
 * 纯 Node.js 本地执行引擎（零 Electron 依赖）。
 * 供 Step 2 JueJie Local Daemon 直接运行，承载完整的隔离内核管理、多跳代理中继、
 * 启动闸门、云端租约心跳、登录态快照自动同步与安全代填能力。
 */
export async function createHeadlessEngine(
  options: HeadlessEngineOptions = {},
): Promise<HeadlessEngine> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ? resolve(options.dataDir) : resolveDefaultDataDir(env);
  mkdirSync(dataDir, { recursive: true });
  const logger = options.logger ?? createConsoleLogger({ component: 'daemon-engine' });
  const appVersion = options.appVersion ?? '0.1.0';
  const fetchImpl: BridgeFetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const authFetch: AuthFetch = (input, init) => fetchImpl(input, init);

  const listeners = new Set<BridgeEventListener>();
  const emitBridgeEvent = <E extends LocalBridgeEventName>(
    event: E,
    payload: LocalBridgeEvents[E],
  ): void => {
    for (const listener of listeners) {
      try {
        listener(event, payload);
      } catch (error) {
        logger.warn('广播 LocalBridge 事件失败', { event, error: String(error) });
      }
    }
  };

  const handle = openDatabase(join(dataDir, 'shadowedge.db'));
  const localWorkspaceId = ensureMetaId(handle, 'local_workspace_id');
  const localDeviceId = ensureMetaId(handle, 'local_device_id');
  normalizeProxyIds(handle);
  handle.db
    .prepare('UPDATE profiles SET workspace_id=? WHERE workspace_id IS NULL')
    .run(localWorkspaceId);
  handle.db
    .prepare('UPDATE proxies SET workspace_id=? WHERE workspace_id IS NULL')
    .run(localWorkspaceId);
  handle.db
    .prepare('UPDATE profile_groups SET workspace_id=? WHERE workspace_id IS NULL')
    .run(localWorkspaceId);

  const profiles = new ProfileRepository(handle);
  const keyring = loadKeyring(dataDir);
  const rpaRepo = new RpaRepository(handle, keyring);
  const groupRepo = new GroupRepository(handle);
  const proxyRepo = new ProxyRepository(handle, keyring);
  const accountRepo = new AccountRepository(handle, keyring);
  const profilesDir = join(dataDir, 'profiles');
  migrateProfileDirectories(profiles, profilesDir, process.cwd());
  recoverWorkspaceBackupDirectories(handle, profilesDir);
  const sessions = new SessionRepository(handle);
  sessions.sweepOrphans();
  profiles.resetActiveStatuses();
  rpaRepo.recoverActiveRuns();

  const trustedKernelKey =
    env.SHADOWEDGE_KERNEL_PUBLIC_KEY ??
    (env.SHADOWEDGE_KERNEL_PUBLIC_KEY_PATH
      ? readFileSync(env.SHADOWEDGE_KERNEL_PUBLIC_KEY_PATH, 'utf8')
      : undefined);
  const kernelDistribution = new KernelDistributionService(dataDir, {
    publicKey: trustedKernelKey,
  });
  const bundledKernel = options.bundledKernel;
  let preservedBundledVersion: string | undefined;
  if (bundledKernel) {
    try {
      kernelDistribution.importBundled(bundledKernel.version, bundledKernel.executablePath);
      kernelDistribution.activate(bundledKernel.version);
      preservedBundledVersion = bundledKernel.version;
    } catch (error) {
      logger.error('保留内置内核失败', { error: String(error) });
    }
  }

  const kernelRuntime = new KernelRuntimeService(
    dataDir,
    env,
    (version) =>
      version ? kernelDistribution.verifyVersion(version) : kernelDistribution.verifyActive(),
    (version) => {
      if (version) return kernelDistribution.getExecutablePath(version);
      const status = kernelDistribution.getStatus();
      return status.available ? status.executablePath : undefined;
    },
    bundledKernel,
  );
  const defaultKernelVersion = (): string | undefined => {
    if (bundledKernel) return preservedBundledVersion;
    return kernelRuntime.getStatus().source === 'installed'
      ? kernelDistribution.getStatus().activeVersion
      : undefined;
  };
  profiles.pinMissingKernelVersions(defaultKernelVersion());

  const mihomoRoutes = new MihomoRouteManager({
    configPath: env.SHADOWEDGE_CLASH_VERGE_CONFIG ?? defaultClashVergeConfigPath(),
    binaryPath: env.SHADOWEDGE_MIHOMO_BINARY ?? defaultMihomoBinaryPath(),
    dataDir: join(dataDir, 'runtime'),
  });

  const authClient = new AuthClient(
    new SecureJsonStore(dataDir, 'auth'),
    () => localDeviceId,
    undefined,
    undefined,
    authFetch,
  );
  const workspaceKeys = new WorkspaceKeys(new SecureJsonStore(dataDir, 'workspace-keys'));
  const configurationTransfer = new ConfigurationTransfer({
    db: handle,
    profileRepo: profiles,
    proxyRepo,
    accountRepo,
    groupRepo,
    rpaRepo,
    profilesDir,
    localWorkspaceId,
  });
  let activeKernel: BrowserKernel | undefined;
  const personalSync = new PersonalSyncService({
    auth: authClient,
    keys: workspaceKeys,
    transfer: configurationTransfer,
    db: handle,
    localWorkspaceId,
    activeProfileIds: async () => activeKernel?.listActive() ?? [],
  });

  const storageStateRepo = new StorageStateRepository(handle, keyring);
  const profileStateSync = new ProfileStateSyncService({
    auth: authClient,
    keys: workspaceKeys,
    states: storageStateRepo,
    db: handle,
  });

  const kernelUpdate = new KernelUpdateService({
    dataDir,
    releases: new KernelReleaseClient(authClient, appVersion),
    getCurrentVersion: () => kernelDistribution.getStatus().activeVersion,
    install: async (archivePath) => {
      if (((await activeKernel?.listActive()) ?? []).length > 0) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境，再安装并切换内核');
      }
      return kernelDistribution.install(archivePath);
    },
    onStateChange: (state) => emitBridgeEvent('runtime:kernelUpdate', state),
  });

  let closeRpaScheduler: (() => Promise<void>) | undefined;
  let closeProxyRecovery: (() => void) | undefined;
  let closeLankunAgent: (() => void) | undefined;
  let activeLocalBridge: LocalBridgeRuntime | undefined;

  const deps: HandlerDeps = {
    logger: logger.child({ component: 'handlers' }),
    mihomoRoutes,
    authClient,
    personalSync,
    profileStateSync,
    configurationTransfer,
    db: handle,
    emit: (event, payload) => {
      if (
        event === 'rpa:progress' &&
        typeof payload === 'object' &&
        payload !== null &&
        'runId' in payload &&
        'step' in payload &&
        'percent' in payload
      ) {
        emitBridgeEvent('runtime:rpaProgress', payload);
      }
    },
    profileRepo: profiles,
    groupRepo,
    proxyRepo,
    accountRepo,
    rpaRepo,
    storageStateRepo,
    audit: new AuditLog(handle),
    sessions,
    kernelRuntime,
    kernelDistribution,
    kernelUpdate,
    defaultKernelVersion,
    rpaArtifactsDir: join(dataDir, 'rpa'),
    dataDir,
    profilesDir,
    downloadsDir: options.downloadsDir ?? resolveDefaultDownloadsDir(env),
    openArtifact: (path) => openNativePath(path, false),
    revealDownload: (filePath) => openNativePath(filePath, true),
    openDownloadsFolder: (directory) => openNativePath(directory, false),
    onLankunAgent: (agent) => {
      closeLankunAgent = () => agent.stop();
      agent.start();
    },
    onRpaScheduler: (scheduler) => {
      closeRpaScheduler = () => scheduler.stop();
      scheduler.start();
    },
    onProxyRecovery: (monitor) => {
      closeProxyRecovery = () => monitor.close();
    },
    resolveExternalProxy: (profileId, proxyId, upstreamSelection) =>
      activeLocalBridge?.resolveBundleProxy(profileId, proxyId, upstreamSelection),
    onExternalProfileExit: (profileId) => {
      activeLocalBridge?.handleKernelExit(profileId);
    },
    onExternalProxyStatus: (status) => {
      emitBridgeEvent('runtime:proxyRouteChanged', status);
    },
    clearExternalSiteData: (input) => {
      if (!activeLocalBridge) throw new ShadowEdgeError('E_INTERNAL', 'LocalBridge 未就绪');
      return activeLocalBridge.clearProfileSiteData(input);
    },
    openExternalUrl: (input) => {
      if (!activeLocalBridge) throw new ShadowEdgeError('E_INTERNAL', 'LocalBridge 未就绪');
      return activeLocalBridge.openProfileUrl(input);
    },
    focusExternalProfile: async (profileId) => {
      await activeLocalBridge?.focusProfile(profileId);
    },
    autofillExternalProfile: (input) => {
      if (!activeLocalBridge) throw new ShadowEdgeError('E_INTERNAL', 'LocalBridge 未就绪');
      return activeLocalBridge.autofillBoundAccountForProfile(input);
    },
  };

  activeKernel = createDesktopKernel(deps);
  const handlers = createHandlers({ ...deps, kernel: activeKernel });
  const localBridge = new LocalBridgeRuntime({
    appVersion,
    shellKind: options.shellKind ?? 'chromium-daemon',
    deviceId: localDeviceId,
    dataDir,
    logger: logger.child({ component: 'local-bridge' }),
    fetchImpl,
    kernel: activeKernel,
    kernelRuntime,
    getKernelVersion: defaultKernelVersion,
    handlers,
    db: handle,
    profileRepo: profiles,
    groupRepo,
    proxyRepo,
    accountRepo,
    storageStateRepo,
    mihomoRoutes,
    emitBridgeEvent,
  });
  activeLocalBridge = localBridge;
  const bridgeHandlers = localBridge.createHandlers();

  let closeRpaBridge: (() => Promise<void>) | undefined;
  const enableRpaBridge = options.enableRpaBridge ?? env.JUNJIE_RPA_BRIDGE_ENABLED !== '0';
  if (enableRpaBridge) {
    const bridgePort = Number(env.JUNJIE_RPA_BRIDGE_PORT ?? '0');
    const rpaBridge = new RpaBridgeServer({
      enabled: true,
      handlers,
      logger,
      appVersion,
      discoveryPath: join(dataDir, 'rpa-bridge.json'),
      port: Number.isFinite(bridgePort) ? bridgePort : 0,
      token: env.JUNJIE_RPA_BRIDGE_TOKEN || undefined,
      listProfiles: () => localBridge.listRpaProfiles(),
      launchProfile: (input) =>
        localBridge.ensureProfileLaunched(input.profileId, {
          ignoreProxyCheck: input.ignoreProxyCheck,
        }),
      clearSiteData: (input) => localBridge.clearProfileSiteData(input),
      openUrl: (input) => localBridge.openProfileUrl(input),
      focusProfile: (profileId) => localBridge.focusProfile(profileId),
      autofillProfile: (input) => localBridge.autofillBoundAccountForProfile(input),
    });
    const info = await rpaBridge.start();
    if (info) {
      closeRpaBridge = () => rpaBridge.stop();
    }
  }

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      closeProxyRecovery?.();
      personalSync.stopAutoSync();
      closeLankunAgent?.();
      await closeRpaBridge?.();
      await closeRpaScheduler?.();
    } catch (error) {
      logger.error('关闭后台任务失败', { error: String(error) });
    }
    try {
      await localBridge.shutdown();
      for (const profileId of await activeKernel.listActive()) {
        await handlers['profile:close'](profileId).catch(() => undefined);
      }
      await activeKernel.closeAll();
    } catch (error) {
      logger.error('关闭运行中环境失败', { error: String(error) });
    }
    try {
      await mihomoRoutes.close();
    } catch (error) {
      logger.error('关闭代理路由失败', { error: String(error) });
    }
    try {
      profiles.resetActiveStatuses();
      sessions.sweepOrphans();
    } catch {
      // ignore cleanup failures
    }
    try {
      handle.close();
    } catch {
      // ignore close failures
    }
  };

  return {
    dataDir,
    deviceId: localDeviceId,
    localBridge,
    bridgeHandlers,
    handlers,
    kernel: activeKernel,
    kernelRuntime,
    kernelDistribution,
    subscribeBridgeEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getActiveCount: () => localBridge.getActiveCount(),
    shutdown,
  };
}
