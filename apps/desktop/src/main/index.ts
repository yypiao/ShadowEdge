import { app, BrowserWindow, ipcMain, net, protocol, shell } from 'electron';
import { join, normalize, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  createConsoleLogger,
  IPC_CHANNELS,
  isShadowEdgeError,
  LOCAL_BRIDGE_CHANNELS,
  LOCAL_BRIDGE_IPC_PREFIX,
  ShadowEdgeError,
} from '@shadowedge/core';
import type { IpcChannel, LocalBridgeChannel, LocalBridgeEventName } from '@shadowedge/core';
import type { BrowserKernel } from '@shadowedge/kernel';
import {
  MihomoRouteManager,
  defaultClashVergeConfigPath,
  defaultMihomoBinaryPath,
} from '@shadowedge/proxy';
import { createDesktopKernel, createHandlers, type HandlerDeps } from './handlers.js';
import { openDatabase, type ShadowEdgeDb } from './services/db.js';
import { loadKeyring } from './services/keyring.js';
import { ProfileRepository } from './services/profile-repository.js';
import { ProxyRepository } from './services/proxy-repository.js';
import { AccountRepository } from './services/account-repository.js';
import { AuditLog, SessionRepository } from './services/local-records.js';
import { KernelRuntimeService } from './services/kernel-runtime.js';
import { KernelDistributionService } from './services/kernel-distribution.js';
import { KernelReleaseClient } from './services/kernel-release-client.js';
import { KernelUpdateService } from './services/kernel-update-service.js';
import { selectKernelPackageDialog } from './services/kernel-distribution-dialog.js';
import { RpaRepository } from './services/rpa-repository.js';
import { RpaBridgeServer } from './services/rpa-bridge-server.js';
import { StorageStateRepository } from './services/storage-state-repository.js';
import { readProfileBackupDialog, saveProfileBackupDialog } from './services/backup-dialog.js';
import { saveProfileInventoryDialog } from './services/inventory-export-dialog.js';
import { GroupRepository } from './services/group-repository.js';
import { migrateProfileDirectories } from './services/profile-directory.js';
import { recoverWorkspaceBackupDirectories } from './services/workspace-backup.js';
import { sendRendererEvent } from './services/renderer-events.js';
import { focusMainWindow } from './services/main-window.js';
import { SecureJsonStore } from './services/secure-store.js';
import { AuthClient, type AuthFetch } from './services/auth-client.js';
import { WorkspaceKeys } from './services/workspace-keys.js';
import { ConfigurationTransfer } from './services/configuration-transfer.js';
import { PersonalSyncService } from './services/personal-sync.js';
import { normalizeProxyIds } from './services/resource-identity.js';
import { ProfileStateSyncService } from './services/profile-state-sync.js';
import {
  buildOfflineFallbackHtml,
  isAllowedBridgeSenderUrl,
  resolveConsoleLoadUrl,
} from './services/console-origin.js';
import { LocalBridgeRuntime } from './services/local-bridge-runtime.js';

const logger = createConsoleLogger({ component: 'main' });

// undici 不读取系统代理，Clash 等工具仅开启 HTTP 代理时会被绕过；net.fetch 走 Chromium 网络栈，
// 默认跟随系统代理设置，账号登录与云同步因此可以复用用户本机代理链路。
const systemProxyFetch: AuthFetch = (input, init) => net.fetch(input, init);

app.setName('铜葫芦');

// 品牌升级不改变本地数据位置；显式 --user-data-dir 仍优先，保证测试与便携实例相互隔离。
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const appData = app.getPath('appData');
  const developmentData = join(appData, '@shadowedge', 'desktop');
  const packagedData = join(appData, 'ShadowEdge');
  const dataDir = app.isPackaged
    ? !existsSync(packagedData) && existsSync(developmentData)
      ? developmentData
      : packagedData
    : developmentData;
  app.setPath('userData', dataDir);
}
app.setAboutPanelOptions({
  applicationName: '铜葫芦 Tonghulu',
  applicationVersion: app.getVersion(),
  copyright: 'Copyright © 2026 Tonghulu',
});

let mainWindow: BrowserWindow | null = null;
let activeKernel: BrowserKernel | undefined;
let activeMihomoRoutes: MihomoRouteManager | undefined;
let activeDatabase: ShadowEdgeDb | undefined;
let activeProfiles: ProfileRepository | undefined;
let activeSessions: SessionRepository | undefined;
let closeActiveProfiles: (() => Promise<void>) | undefined;
let closeActiveRpaScheduler: (() => Promise<void>) | undefined;
let closeActiveRpaBridge: (() => Promise<void>) | undefined;
let closeActiveProxyRecovery: (() => void) | undefined;
// file:// 下 ES module 受 CORS 限制无法加载，注册特权自定义协议作为渲染层 origin。
// 必须在 app ready 之前声明特权，之后才能 protocol.handle。
const RENDERER_SCHEME = 'seapp';
let closeActivePersonalSync: (() => void) | undefined;
let closeActiveLankunAgent: (() => void) | undefined;
let activeLocalBridge: LocalBridgeRuntime | undefined;
let allowedBridgeOrigins: ReadonlySet<string> = new Set([`${RENDERER_SCHEME}://app`]);
let shutdownStarted = false;

protocol.registerSchemesAsPrivileged([
  {
    scheme: RENDERER_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

function registerRendererProtocol(): void {
  const rendererDir = join(__dirname, '../renderer');
  protocol.handle(RENDERER_SCHEME, (request) => {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    const filePath = normalize(join(rendererDir, pathname));
    // 防目录穿越：协议根必须收敛在渲染层产物目录内。
    if (filePath !== rendererDir && !filePath.startsWith(rendererDir + sep)) {
      return new Response('forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(filePath).toString());
  });
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: '铜葫芦 Tonghulu',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 安全基线：渲染进程完全沙箱化，禁止 Node 集成。
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  mainWindow = window;

  window.on('ready-to-show', () => {
    if (!window.isDestroyed()) window.show();
  });
  window.once('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });

  // 外部链接一律交给系统浏览器，避免在应用内产生非受控会话。
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 桌面端默认直接打开统一云端首页（https://b.lankun.xyz/），本地调试旧渲染层可设 SHADOWEDGE_USE_BUNDLED_UI=1。
  const target = resolveConsoleLoadUrl(process.env, { defaultRemote: true });
  allowedBridgeOrigins = target.allowedOrigins;

  // 防止持有 LocalBridge 的主窗口被导航到非白名单第三方站点。
  window.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('data:text/html')) return;
    if (!isAllowedBridgeSenderUrl(url, allowedBridgeOrigins)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  // 远程控制台断网兜底：不中断本机已运行的隔离店铺，提供一键重试与运行态提示。
  window.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || target.mode !== 'remote-web') return;
    const activeCount = activeLocalBridge?.getActiveCount() ?? 0;
    void window.loadURL(buildOfflineFallbackHtml(validatedURL || target.url, activeCount));
  });

  void window.loadURL(target.url);
}

function bundledKernelRuntime(): { version: string; executablePath: string } | undefined {
  if (!app.isPackaged) return undefined;
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(process.resourcesPath, 'kernel', 'manifest.json'), 'utf8'),
    );
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new Error('manifest');
    const version = (value as Record<string, unknown>).version;
    if (typeof version !== 'string' || !version) throw new Error('version');
    const executablePath = join(
      process.resourcesPath,
      'kernel',
      'Chromium.app',
      'Contents',
      'MacOS',
      'Chromium',
    );
    return { version, executablePath };
  } catch (error) {
    throw new ShadowEdgeError('E_KERNEL_PACKAGE_INVALID', '安装包内置 Chromium 清单缺失或损坏', {
      cause: error,
    });
  }
}

function ensureMetaId(handle: ShadowEdgeDb, key: string): string {
  const existing = handle.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as
    { value?: string } | undefined;
  if (typeof existing?.value === 'string' && existing.value) return existing.value;
  const value = randomUUID();
  handle.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run(key, value);
  return value;
}

async function registerIpc(): Promise<void> {
  const dataDir = app.getPath('userData');
  const handle = openDatabase(join(dataDir, 'shadowedge.db'));
  const localWorkspaceId = ensureMetaId(handle, 'local_workspace_id');
  const localDeviceId = ensureMetaId(handle, 'local_device_id');
  const migratedProxyIds = normalizeProxyIds(handle);
  if (migratedProxyIds.size > 0) {
    logger.info('已为历史代理分配独立 UUID', { count: migratedProxyIds.size });
  }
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
  // 上次异常退出留下的未关闭会话统一收口，避免状态假活。
  const orphans = sessions.sweepOrphans();
  const staleProfiles = profiles.resetActiveStatuses();
  const interruptedRuns = rpaRepo.recoverActiveRuns();
  if (orphans > 0 || staleProfiles > 0 || interruptedRuns > 0) {
    logger.info('清理异常退出状态', {
      sessions: orphans,
      profiles: staleProfiles,
      rpaRuns: interruptedRuns,
    });
  }

  const trustedKernelKey =
    process.env.SHADOWEDGE_KERNEL_PUBLIC_KEY ??
    (process.env.SHADOWEDGE_KERNEL_PUBLIC_KEY_PATH
      ? readFileSync(process.env.SHADOWEDGE_KERNEL_PUBLIC_KEY_PATH, 'utf8')
      : undefined);
  const kernelDistribution = new KernelDistributionService(dataDir, {
    publicKey: trustedKernelKey,
  });
  const bundledKernel = bundledKernelRuntime();
  let preservedBundledVersion: string | undefined;
  if (bundledKernel) {
    try {
      kernelDistribution.importBundled(bundledKernel.version, bundledKernel.executablePath);
      kernelDistribution.activate(bundledKernel.version);
      preservedBundledVersion = bundledKernel.version;
    } catch (error) {
      // 导入失败不阻止 App 使用当前内置内核，但不能把历史环境贸然固定到该版本。
      logger.error('保留 App 内置内核失败；请检查磁盘空间和权限', { error: String(error) });
    }
  }
  const kernelRuntime = new KernelRuntimeService(
    dataDir,
    process.env,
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
  const pinnedProfiles = profiles.pinMissingKernelVersions(defaultKernelVersion());
  if (pinnedProfiles > 0) logger.info('历史环境已固定当前内核版本', { profiles: pinnedProfiles });

  const mihomoRoutes = new MihomoRouteManager({
    configPath: process.env.SHADOWEDGE_CLASH_VERGE_CONFIG ?? defaultClashVergeConfigPath(),
    binaryPath: process.env.SHADOWEDGE_MIHOMO_BINARY ?? defaultMihomoBinaryPath(),
    dataDir: join(dataDir, 'runtime'),
  });
  activeMihomoRoutes = mihomoRoutes;

  const authClient = new AuthClient(
    new SecureJsonStore(dataDir, 'auth'),
    () => localDeviceId,
    undefined,
    undefined,
    systemProxyFetch,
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
  const personalSync = new PersonalSyncService({
    auth: authClient,
    keys: workspaceKeys,
    transfer: configurationTransfer,
    db: handle,
    localWorkspaceId,
    activeProfileIds: async () => activeKernel?.listActive() ?? [],
    onChanged: () =>
      sendRendererEvent(mainWindow, 'configurationBinding:changed', personalSync.getBindingView()),
  });
  personalSync.startAutoSync();
  closeActivePersonalSync = () => personalSync.stopAutoSync();

  const storageStateRepo = new StorageStateRepository(handle, keyring);
  const profileStateSync = new ProfileStateSyncService({
    auth: authClient,
    keys: workspaceKeys,
    states: storageStateRepo,
    db: handle,
  });

  const kernelUpdate = new KernelUpdateService({
    dataDir,
    releases: new KernelReleaseClient(authClient, app.getVersion()),
    getCurrentVersion: () => kernelDistribution.getStatus().activeVersion,
    install: async (archivePath) => {
      if (((await activeKernel?.listActive()) ?? []).length > 0) {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境，再安装并切换内核');
      }
      return kernelDistribution.install(archivePath);
    },
    onStateChange: (state) => sendRendererEvent(mainWindow, 'kernelUpdate:stateChanged', state),
  });

  const deps: HandlerDeps = {
    logger: logger.child({ component: 'handlers' }),
    mihomoRoutes,
    authClient,
    personalSync,
    profileStateSync,
    configurationTransfer,
    db: handle,
    emit: (event, payload) => sendRendererEvent(mainWindow, event, payload),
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
    selectKernelPackage: selectKernelPackageDialog,
    rpaArtifactsDir: join(dataDir, 'rpa'),
    dataDir,
    onLankunAgent: (agent) => {
      closeActiveLankunAgent = () => agent.stop();
      agent.start();
    },
    profilesDir,
    // 冒烟测试与便携部署可覆盖下载位置；默认仍使用系统下载目录下的独立子目录。
    downloadsDir: process.env.SHADOWEDGE_DOWNLOADS_DIR
      ? resolve(process.env.SHADOWEDGE_DOWNLOADS_DIR)
      : join(app.getPath('downloads'), 'JueJie'),
    openArtifact: async (path) => {
      const error = await shell.openPath(path);
      if (error) throw new ShadowEdgeError('E_INTERNAL', `无法打开 RPA 产物: ${error}`);
    },
    revealDownload: (filePath) => {
      shell.showItemInFolder(filePath);
    },
    openDownloadsFolder: async (directory) => {
      const error = await shell.openPath(directory);
      if (error) throw new Error(error);
    },
    saveProfileBackup: saveProfileBackupDialog,
    saveProfileInventory: saveProfileInventoryDialog,
    readProfileBackup: readProfileBackupDialog,
    onRpaScheduler: (scheduler) => {
      closeActiveRpaScheduler = () => scheduler.stop();
      scheduler.start();
    },
    onProxyRecovery: (monitor) => {
      closeActiveProxyRecovery = () => monitor.close();
    },
    resolveExternalProxy: (profileId, proxyId, upstreamSelection) =>
      activeLocalBridge?.resolveBundleProxy(profileId, proxyId, upstreamSelection),
    onExternalProfileExit: (profileId) => {
      activeLocalBridge?.handleKernelExit(profileId);
    },
    onExternalProxyStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(`${LOCAL_BRIDGE_IPC_PREFIX}runtime:proxyRouteChanged`, status);
      }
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
  activeDatabase = handle;
  activeProfiles = profiles;
  activeSessions = sessions;
  const handlers = createHandlers({ ...deps, kernel: activeKernel });

  const localBridge = new LocalBridgeRuntime({
    appVersion: app.getVersion(),
    deviceId: localDeviceId,
    dataDir,
    logger: logger.child({ component: 'local-bridge' }),
    fetchImpl: (url, init) => net.fetch(url, init),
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
    emitBridgeEvent: <E extends LocalBridgeEventName>(event: E, payload: unknown) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(`${LOCAL_BRIDGE_IPC_PREFIX}${event}`, payload);
      }
    },
  });
  activeLocalBridge = localBridge;
  const bridgeHandlers = localBridge.createHandlers();

  for (const channel of LOCAL_BRIDGE_CHANNELS) {
    ipcMain.handle(`${LOCAL_BRIDGE_IPC_PREFIX}${channel}`, async (event, payload: unknown) => {
      const senderUrl = event.senderFrame?.url;
      if (!isAllowedBridgeSenderUrl(senderUrl, allowedBridgeOrigins)) {
        throw new ShadowEdgeError(
          'E_BRIDGE_ORIGIN_DENIED',
          '拒绝来自非白名单 Origin 的 LocalBridge 调用',
        );
      }
      const handler = bridgeHandlers[channel as LocalBridgeChannel];
      try {
        return await (handler as (input: unknown) => unknown)(payload);
      } catch (error) {
        logger.error('LocalBridge 调用失败', { channel, error: String(error) });
        if (isShadowEdgeError(error)) throw error;
        throw new ShadowEdgeError('E_INTERNAL', (error as Error).message ?? '未知错误', {
          cause: error,
        });
      }
    });
  }
  closeActiveProfiles = async () => {
    const kernel = activeKernel;
    if (!kernel) return;
    for (const profileId of await kernel.listActive()) {
      try {
        await handlers['profile:close'](profileId);
      } catch (error) {
        logger.error('退出时保存环境状态失败', { profileId, error: String(error) });
      }
    }
    await kernel.closeAll();
  };

  for (const channel of IPC_CHANNELS) {
    ipcMain.handle(channel, async (_event, payload: unknown) => {
      const handler = handlers[channel as IpcChannel];
      if (!handler) {
        throw new ShadowEdgeError('E_INTERNAL', `未实现的通道: ${channel}`);
      }
      try {
        return await (handler as (input: unknown) => unknown)(payload);
      } catch (error) {
        logger.error('IPC 调用失败', { channel, error: String(error) });
        if (isShadowEdgeError(error)) throw error;
        throw new ShadowEdgeError('E_INTERNAL', (error as Error).message ?? '未知错误', {
          cause: error,
        });
      }
    });
  }

  const bridgeEnabled = process.env.JUNJIE_RPA_BRIDGE_ENABLED !== '0';
  const bridgePort = Number(process.env.JUNJIE_RPA_BRIDGE_PORT ?? '0');
  const rpaBridge = new RpaBridgeServer({
    enabled: bridgeEnabled,
    handlers,
    logger,
    appVersion: app.getVersion(),
    discoveryPath: join(dataDir, 'rpa-bridge.json'),
    port: Number.isFinite(bridgePort) ? bridgePort : 0,
    token: process.env.JUNJIE_RPA_BRIDGE_TOKEN || undefined,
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
  const bridgeInfo = await rpaBridge.start();
  if (bridgeInfo) {
    closeActiveRpaBridge = () => rpaBridge.stop();
    logger.info('本地 RPA Bridge 已就绪', { ...bridgeInfo });
  }

  // 已登录工作区启动后立即全量对账；此后由配置变更触发增量同步，每小时再全量对账。
  if (authClient.getSession()) {
    void personalSync.syncAfterLogin().catch((error: unknown) => {
      logger.warn('启动时自动同步未完成，本地功能继续可用', { error: String(error) });
    });
  }
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
app.on('second-instance', () => {
  if (!focusMainWindow(mainWindow) && app.isReady() && !shutdownStarted) createWindow();
});

if (singleInstance)
  app.whenReady().then(() => {
    registerRendererProtocol();
    void registerIpc().catch((error: unknown) => {
      logger.error('主进程初始化失败', { error: String(error) });
    });
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (shutdownStarted) return;
  event.preventDefault();
  shutdownStarted = true;
  void (async () => {
    try {
      closeActiveProxyRecovery?.();
      closeActivePersonalSync?.();
      closeActiveLankunAgent?.();
      await closeActiveRpaBridge?.();
      await closeActiveRpaScheduler?.();
    } catch (error) {
      logger.error('退出时停止 RPA 定时调度失败', { error: String(error) });
    }
    try {
      await activeLocalBridge?.shutdown();
      await closeActiveProfiles?.();
    } catch (error) {
      logger.error('退出时回收浏览器失败', { error: String(error) });
    }
    try {
      await activeMihomoRoutes?.close();
    } catch (error) {
      logger.error('退出时回收 Clash 节点路由失败', { error: String(error) });
    }
    try {
      activeProfiles?.resetActiveStatuses();
      activeSessions?.sweepOrphans();
    } catch (error) {
      logger.error('退出时收口会话状态失败', { error: String(error) });
    }
    try {
      activeDatabase?.close();
    } catch (error) {
      logger.error('退出时关闭数据库失败', { error: String(error) });
    }
    // 清理完成后直接退出；再次触发 before-quit 可能在 macOS 留下数据库已关闭的窗口。
    app.exit(0);
  })();
});
