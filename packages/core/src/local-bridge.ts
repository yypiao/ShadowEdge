import type {
  AccountAutofillResult,
  ClashVergeNode,
  IsoDateTime,
  KernelRuntimeStatus,
  LaunchResult,
  PasskeyCredentialInfo,
  Platform,
  ProfileClearSiteDataInput,
  ProfileClearSiteDataResult,
  ProfileDownloadItem,
  ProfileOpenUrlInput,
  ProfileOpenUrlResult,
  ProfileProxyChainStatus,
  ProfileProxyStatus,
  ProxyCheckMode,
  ProxyCredentialInput,
  ProxyHealth,
  RpaRecordingResult,
  RpaRecordingState,
  RpaRun,
  Uuid,
} from './types.js';
import type { AuthSessionInfo } from './identity.js';
import type { KernelUpdateState, KernelUpdateVersionInput } from './kernel-release.js';
import type { ErrorPayload } from './errors.js';
import type { Result } from './result.js';
import type {
  CloudOwnerScope,
  CloudProxy,
  LocalMigrationResult,
  LocalMigrationSummary,
  ProfileHealthCheckReport,
} from './cloud-console.js';

export type LocalBridgeShellKind = 'electron-thin' | 'chromium-daemon';

export type LocalBridgeFeature =
  | 'profile.launch.v1'
  | 'profile.siteData.v1'
  | 'proxy.chain.v1'
  | 'proxy.failover.v1'
  | 'proxy.clashVerge.v1'
  | 'proxy.systemUpstream.v1'
  | 'account.autofill.v1'
  | 'passkey.v1'
  | 'rpa.local.v1'
  | 'kernel.update.v1'
  | 'migration.localWorkspace.v1';

export interface SystemProxyStatus {
  detected: boolean;
  reachable: boolean;
  protocol?: 'http' | 'https' | 'socks5';
  host?: string;
  port?: number;
  source?: 'macos-scutil' | 'windows-registry' | 'env';
  latencyMs?: number;
  error?: string;
  checkedAt: IsoDateTime;
}

export interface LocalBridgeCapabilities {
  bridgeVersion: string;
  shellKind: LocalBridgeShellKind;
  appVersion: string;
  platform: Platform;
  arch: string;
  deviceId: Uuid;
  kernelVersion?: string;
  kernelReady: boolean;
  features: ReadonlyArray<LocalBridgeFeature>;
}

export type LaunchTelemetryStage =
  | 'fingerprint-audit'
  | 'lease-and-state'
  | 'proxy-gate'
  | 'kernel-start';

export interface ActiveProfileRuntimeView {
  profileId: Uuid;
  ownerId: Uuid;
  status: 'launching' | 'running';
  stage?: LaunchTelemetryStage;
  startedAt?: IsoDateTime;
  exitIp?: string;
  leaseExpiresAt?: IsoDateTime;
  configOutdated?: boolean;
  proxyStatus?: ProfileProxyStatus;
}

export interface SyncAuthSessionInput {
  apiBaseUrl: string;
  accessToken: string;
  refreshToken: string;
  session: AuthSessionInfo;
  ownerScope: CloudOwnerScope;
}

export interface SyncAuthSessionResult {
  boundOwnerId: Uuid;
  activeProfileIds: Uuid[];
}

/**
 * 传输无关的本地执行引擎桥接契约（window.juejieBridge）。
 * Step 1 由 Electron Preload 在严格白名单 Origin 注入；
 * Step 2 由自研 Chromium 内置扩展通过 Native Messaging 注入，Web 与 Go 服务端零业务改动。
 */
export interface LocalBridgeApi {
  'runtime:getCapabilities': () => LocalBridgeCapabilities;
  'runtime:detectSystemProxy': () => SystemProxyStatus;
  'runtime:syncAuthSession': (input: SyncAuthSessionInput) => SyncAuthSessionResult;
  'runtime:clearAuthSession': (input?: { forceCloseActive?: boolean }) => void;
  'runtime:listActive': () => ActiveProfileRuntimeView[];

  'profile:launch': (input: {
    profileId: Uuid;
    launchTicket: string;
    ignoreProxyCheck?: boolean;
  }) => LaunchResult;
  'profile:launchMany': (input: {
    items: Array<{ profileId: Uuid; launchTicket: string; ignoreProxyCheck?: boolean }>;
    concurrency?: number;
  }) => Array<Result<LaunchResult, ErrorPayload>>;
  'profile:focus': (profileId: Uuid) => void;
  'profile:clearSiteData': (input: ProfileClearSiteDataInput) => ProfileClearSiteDataResult;
  'profile:openUrl': (input: ProfileOpenUrlInput) => ProfileOpenUrlResult;
  'profile:close': (profileId: Uuid) => void;
  'profile:closeMany': (profileIds: Uuid[]) => Array<Result<{ profileId: Uuid }, ErrorPayload>>;

  'profile:getProxyStatus': (profileId: Uuid) => ProfileProxyStatus;
  'profile:restorePrimaryProxy': (profileId: Uuid) => ProfileProxyStatus;
  'profile:checkProxyChain': (profileId: Uuid) => ProfileProxyChainStatus;
  'profile:healthCheck': (input: {
    profileId: Uuid;
    checkTicket: string;
  }) => ProfileHealthCheckReport;
  'profile:listDownloads': (profileId: Uuid) => ProfileDownloadItem[];
  'profile:openDownloadsFolder': (profileId: Uuid) => void;
  'profile:showDownloadInFolder': (input: { profileId: Uuid; downloadId: string }) => void;

  'proxy:checkRoute': (input: {
    proxyId: Uuid;
    upstreamIds?: Uuid[];
    mode?: ProxyCheckMode;
    probeTicket: string;
  }) => ProxyHealth;
  'proxy:checkDraft': (input: ProxyCredentialInput) => ProxyHealth;
  'clashVerge:listNodes': () => ClashVergeNode[];
  'clashVerge:syncCloudProxy': (input: {
    nodeName: string;
    proxyId?: Uuid;
    label?: string;
  }) => CloudProxy;

  'account:autofill': (input: {
    profileId: Uuid;
    accountId: Uuid;
    autofillTicket: string;
    submit?: boolean;
    targetOrigin?: string;
    allowedDomains?: string[];
    preFillClickSelectors?: string[];
    submitSelector?: string;
  }) => AccountAutofillResult;
  'passkey:register': (input: { profileId: Uuid; accountId: Uuid }) => PasskeyCredentialInfo;
  'passkey:cancelRegistration': (input: { accountId: Uuid }) => void;

  'rpa:run': (input: {
    workflowId: Uuid;
    profileIds: Uuid[];
    inputs?: Record<string, unknown>;
  }) => RpaRun[];
  'rpa:startRecording': (input: { profileId: Uuid; startUrl: string }) => RpaRecordingState;
  'rpa:stopRecording': (profileId: Uuid) => RpaRecordingResult;
  'rpa:cancel': (runId: Uuid) => void;
  'rpa:openArtifact': (input: { runId: Uuid; uri: string }) => void;

  'kernel:getStatus': () => KernelRuntimeStatus;
  'kernelUpdate:getState': () => KernelUpdateState;
  'kernelUpdate:check': () => KernelUpdateState;
  'kernelUpdate:download': (input: KernelUpdateVersionInput) => KernelUpdateState;
  'kernelUpdate:installPending': () => KernelUpdateState;
  'kernelUpdate:cancel': () => KernelUpdateState;

  'migration:inspectLocal': () => LocalMigrationSummary;
  'migration:uploadLocal': (input: { includeLoginStates: boolean }) => LocalMigrationResult;
}

export type LocalBridgeChannel = keyof LocalBridgeApi;
export type LocalBridgeRequest<C extends LocalBridgeChannel> = Parameters<LocalBridgeApi[C]>[0];
export type LocalBridgeResponse<C extends LocalBridgeChannel> = ReturnType<LocalBridgeApi[C]>;

export interface LocalBridgeEvents {
  'runtime:profileStatus': {
    profileId: Uuid;
    status: 'idle' | 'launching' | 'running' | 'error';
    stage?: LaunchTelemetryStage;
    stageStatus?: 'running' | 'passed' | 'failed';
    detail?: string;
    exitIp?: string;
    leaseExpiresAt?: IsoDateTime;
    configOutdated?: boolean;
  };
  'runtime:proxyRouteChanged': ProfileProxyStatus;
  'runtime:stateSyncChanged': {
    profileId: Uuid;
    status: 'uploading' | 'synced' | 'queued_offline' | 'error';
    generation?: number;
    detail?: string;
  };
  'runtime:rpaProgress': {
    runId: Uuid;
    profileId?: Uuid;
    step: string;
    percent: number;
    status?: RpaRun['status'];
  };
  'runtime:kernelUpdate': KernelUpdateState;
  'runtime:sessionRevoked': {
    reason: 'token_expired' | 'lease_revoked' | 'switched';
    profileIds?: Uuid[];
    detail?: string;
  };
}

export type LocalBridgeEventName = keyof LocalBridgeEvents;

/** IPC 前缀隔离，避免与存量 IpcApi 通道名冲突，保证两套通道在过渡期可并存。 */
export const LOCAL_BRIDGE_IPC_PREFIX = 'bridge:';

export const LOCAL_BRIDGE_CHANNELS: LocalBridgeChannel[] = [
  'runtime:getCapabilities',
  'runtime:detectSystemProxy',
  'runtime:syncAuthSession',
  'runtime:clearAuthSession',
  'runtime:listActive',
  'profile:launch',
  'profile:launchMany',
  'profile:focus',
  'profile:clearSiteData',
  'profile:openUrl',
  'profile:close',
  'profile:closeMany',
  'profile:getProxyStatus',
  'profile:restorePrimaryProxy',
  'profile:checkProxyChain',
  'profile:healthCheck',
  'profile:listDownloads',
  'profile:openDownloadsFolder',
  'profile:showDownloadInFolder',
  'proxy:checkRoute',
  'proxy:checkDraft',
  'clashVerge:listNodes',
  'clashVerge:syncCloudProxy',
  'account:autofill',
  'passkey:register',
  'passkey:cancelRegistration',
  'rpa:run',
  'rpa:startRecording',
  'rpa:stopRecording',
  'rpa:cancel',
  'rpa:openArtifact',
  'kernel:getStatus',
  'kernelUpdate:getState',
  'kernelUpdate:check',
  'kernelUpdate:download',
  'kernelUpdate:installPending',
  'kernelUpdate:cancel',
  'migration:inspectLocal',
  'migration:uploadLocal',
];

export const LOCAL_BRIDGE_EVENTS: LocalBridgeEventName[] = [
  'runtime:profileStatus',
  'runtime:proxyRouteChanged',
  'runtime:stateSyncChanged',
  'runtime:rpaProgress',
  'runtime:kernelUpdate',
  'runtime:sessionRevoked',
];

export interface JueJieBridge {
  invoke: <C extends LocalBridgeChannel>(
    channel: C,
    ...args: Parameters<LocalBridgeApi[C]>
  ) => Promise<Awaited<ReturnType<LocalBridgeApi[C]>>>;
  subscribe: <E extends LocalBridgeEventName>(
    event: E,
    handler: (payload: LocalBridgeEvents[E]) => void,
  ) => () => void;
}
