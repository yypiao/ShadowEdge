import type {
  AccountAutofillResult,
  AccountCredential,
  AccountCredentialInput,
  AccountWorkspaceList,
  AdditionalAccount,
  AdditionalAccountInput,
  BatchImportCommitResult,
  BatchImportRow,
  BatchValidationReport,
  BindProfilesToProxyInput,
  BindProfilesToProxyResult,
  BoundProfileBrief,
  BrowserProfile,
  ClashVergeNode,
  DeviceApprovalItem,
  DeviceMarketOrder,
  DeviceMarketSKU,
  DiagnosticsBundleResult,
  DiagnosticsUploadInput,
  DiagnosticsUploadResult,
  GrantMembersToProfileInput,
  GrantProfilesToMemberInput,
  IsoDateTime,
  MemberHandoverResult,
  ProfileGovernance,
  ProfileGovernanceInput,
  ProfileGrant,
  ProfileLockState,
  ProfileTempGrant,
  ProxyHistoryRecord,
  TeamBookmark,
  TeamExtension,
  TeamSecurityPolicy,
  FingerprintProfile,
  FingerprintEnvironmentOverrides,
  KernelDistributionStatus,
  KernelPackageInstallResult,
  KernelRuntimeConfig,
  KernelRuntimeStatus,
  LocalAuditEvent,
  LocalAuditQuery,
  PasskeyCredentialInfo,
  LaunchOptions,
  LaunchResult,
  ProfileBatchUpdateInput,
  ProfileCreateInput,
  ProfileDownloadItem,
  ProfileUpdateInput,
  ProfileGroupInput,
  ProfileGroup,
  ProfileBackupExportResult,
  ProfileClearCacheInput,
  ProfileClearCacheResult,
  ProfileClearCookiesResult,
  ProfileClearSiteDataInput,
  ProfileClearSiteDataResult,
  ProfileOpenUrlInput,
  ProfileOpenUrlResult,
  ProfileCloneInput,
  ProfileCloneResult,
  ProfileCookieExportResult,
  ProfileCookieImportInput,
  ProfileCookieImportResult,
  ProfileInventoryExportResult,
  ProfileBackupImportResult,
  ProfileReorderInput,
  ProfileStateVersion,
  ProfileStateVersionList,
  ProfileStateRestoreResult,
  ProfileTransferInput,
  WorkspaceBackupExportResult,
  WorkspaceBackupPreviewResult,
  WorkspaceBackupRestoreResult,
  Platform,
  PlatformPolicyCatalog,
  ProfileSiteSwitchResult,
  ProfileProxyStatus,
  ProfileProxyChainStatus,
  ProxyResourceRoute,
  ProxyResourceRouteInput,
  ProxyCredential,
  ProxyCredentialInput,
  ProxyHealth,
  ProxyRouteCheckInput,
  ProxyCheckManyInput,
  RpaRun,
  RpaRunInput,
  RpaSchedule,
  RpaScheduleInput,
  RpaRecordingResult,
  RpaRecordingState,
  RpaWorkflow,
  RpaWorkflowInput,
  Uuid,
} from './types.js';
import type { KernelUpdateCheckInput, KernelUpdateState, KernelUpdateVersionInput } from './kernel-release.js';
import type {
  AuthForgotPasswordInput,
  AuthLoginInput,
  AuthMailRequestResult,
  AuthRegisterInput,
  AuthRegisterResult,
  AuthResendVerificationInput,
  AuthResetPasswordInput,
  AuthResetPasswordResult,
  AuthSessionInfo,
  AuthVerifyEmailInput,
  AuthVerifyEmailResult,
  AuthServerConfig,
  AuthServerHealth,
  ConfigurationBindingRetryInput,
  ConfigurationBindingUnbindInput,
  LocalConfigurationBindingView,
} from './identity.js';
import type {
  OrganizationCurrentContext,
  OrganizationCurrentResult,
  OrganizationDirectory,
  OrganizationInvitation,
  OrganizationInviteInput,
  OrganizationMemberRemoveInput,
  OrganizationMemberStatusInput,
  OrganizationMemberUpdateInput,
  OrganizationMemberView,
  PendingOrganizationInvitation,
} from './organization.js';
import type {
  PersonalSyncStatus, SyncNowResult, SyncRestoreInput, SyncRestoreResult,
} from './personal-sync.js';
import type {
  LankunAgentAcceptingInput,
  LankunAgentEnabledInput,
  LankunAgentEnrollInput,
  LankunAgentStatus,
} from './lankun-agent.js';
import type { ErrorPayload } from './errors.js';
import type { Result } from './result.js';
import type {
  ProfileStateCloudRestoreResult,
  ProfileStateSyncDescriptor,
  ProfileStateSyncUploadResult,
} from './profile-state-sync.js';

/**
 * 渲染进程 ↔ 主进程 的唯一 IPC 契约。
 * 渲染层不得直接触达文件系统、网络或子进程，全部经由此处的白名单通道。
 */
export interface IpcApi {
  'auth:register': (input: AuthRegisterInput) => AuthRegisterResult;
  'auth:verifyEmail': (input: AuthVerifyEmailInput) => AuthVerifyEmailResult;
  'auth:resendVerification': (input: AuthResendVerificationInput) => AuthMailRequestResult;
  'auth:login': (input: AuthLoginInput) => AuthSessionInfo;
  'auth:logout': () => void;
  'auth:forgotPassword': (input: AuthForgotPasswordInput) => AuthMailRequestResult;
  'auth:resetPassword': (input: AuthResetPasswordInput) => AuthResetPasswordResult;
  'auth:getSession': () => AuthSessionInfo | undefined;
  'auth:getServerConfig': () => AuthServerConfig;
  'auth:setServerConfig': (input: { url: string }) => AuthServerConfig;
  'auth:checkServer': () => AuthServerHealth;

  'organization:getContext': () => OrganizationCurrentResult;
  'organization:listPendingInvitations': () => PendingOrganizationInvitation[];
  'organization:create': (input: { name: string }) => OrganizationCurrentContext;
  'organization:acceptInvitation': (invitationId: Uuid) => OrganizationCurrentContext;
  'organization:listMembers': () => OrganizationDirectory;
  'organization:inviteMember': (input: OrganizationInviteInput) => OrganizationInvitation;
  'organization:updateMember': (input: OrganizationMemberUpdateInput) => OrganizationMemberView;
  'organization:setMemberStatus': (input: OrganizationMemberStatusInput) => OrganizationMemberView;
  'organization:removeMember': (input: OrganizationMemberRemoveInput) => void;
  'organization:revokeInvitation': (invitationId: Uuid) => void;

  /** 绑定输入由主进程从当前工作区生成，渲染层不能伪造清单或归属。 */
  'configurationBinding:getStatus': () => LocalConfigurationBindingView;
  'configurationBinding:bindCurrentWorkspace': () => LocalConfigurationBindingView;
  'configurationBinding:unbindCurrentWorkspace': (
    input: ConfigurationBindingUnbindInput,
  ) => LocalConfigurationBindingView;
  'configurationBinding:retry': (
    input: ConfigurationBindingRetryInput,
  ) => LocalConfigurationBindingView;

  'sync:getStatus': () => PersonalSyncStatus;
  'sync:now': () => SyncNowResult;
  'sync:restore': (input: SyncRestoreInput) => SyncRestoreResult;

  'profile:list': (query?: { groupId?: Uuid; keyword?: string; tag?: string; view?: 'active' | 'trash' }) => BrowserProfile[];
  'profile:get': (id: Uuid) => BrowserProfile;
  'profile:reorder': (input: ProfileReorderInput) => BrowserProfile[];
  'profile:create': (input: ProfileCreateInput) => BrowserProfile;
  'profileGroup:list': () => ProfileGroup[];
  'profileGroup:save': (input: ProfileGroupInput) => ProfileGroup;
  'profileGroup:delete': (id: Uuid) => void;
  /** 批量操作按输入顺序返回独立结果，单个失败不中断整批。 */
  'profile:createMany': (input: {
    items: ProfileCreateInput[];
  }) => Array<Result<BrowserProfile, ErrorPayload>>;
  'profile:update': (input: { id: Uuid; patch: ProfileUpdateInput }) => BrowserProfile;
  'profile:updateMany': (input: ProfileBatchUpdateInput) => Array<Result<BrowserProfile, ErrorPayload>>;
  'profile:prepareKernelUpgrade': (input: { profileId: Uuid; targetVersion: string }) => BrowserProfile;
  'profile:commitKernelUpgrade': (input: { profileId: Uuid; upgradeProfileId: Uuid; confirmed: boolean }) => BrowserProfile;
  'profile:delete': (id: Uuid) => BrowserProfile;
  'profile:restore': (id: Uuid) => BrowserProfile;
  'profile:deletePermanent': (id: Uuid) => void;
  'platformPolicy:list': () => PlatformPolicyCatalog;
  'profile:switchSite': (input: { profileId: Uuid; siteId: string }) => ProfileSiteSwitchResult;
  'profile:launch': (options: LaunchOptions) => LaunchResult;
  'profile:getProxyStatus': (profileId: Uuid) => ProfileProxyStatus;
  'profile:checkProxyChain': (profileId: Uuid) => ProfileProxyChainStatus;
  'profile:checkProxyChainMany': (input: {
    profileIds: Uuid[];
  }) => Array<Result<ProfileProxyChainStatus, ErrorPayload>>;
  /** 用户明确操作且主链路实时健康后，仅让后续新连接切回主代理。 */
  'profile:restorePrimaryProxy': (profileId: Uuid) => ProfileProxyStatus;
  'profile:listProxyResourceRoutes': (profileId: Uuid) => ProxyResourceRoute[];
  'profile:upsertProxyResourceRoute': (input: ProxyResourceRouteInput) => ProxyResourceRoute;
  'profile:deleteProxyResourceRoute': (input: ProxyResourceRouteInput) => void;
  'profile:launchMany': (input: {
    items: LaunchOptions[];
  }) => Array<Result<LaunchResult, ErrorPayload>>;
  'profile:close': (id: Uuid) => void;
  'profile:listDownloads': (input: { profileId: Uuid }) => ProfileDownloadItem[];
  'profile:showDownloadInFolder': (input: { profileId: Uuid; downloadId: string }) => void;
  'profile:openDownloadsFolder': (input: { profileId: Uuid }) => void;
  'profile:openDownloadsPage': (input: { profileId: Uuid }) => void;
  'profile:openNotificationSettings': (input: { profileId: Uuid }) => void;
  'profile:closeMany': (input: {
    profileIds: Uuid[];
  }) => Array<Result<{ profileId: Uuid }, ErrorPayload>>;
  'profile:export': (input: {
    profileId: Uuid;
    passphrase: string;
  }) => ProfileBackupExportResult;
  'profile:exportInventory': (input: {
    profileIds: Uuid[];
  }) => ProfileInventoryExportResult;
  'profile:import': (input: {
    passphrase: string;
    name?: string;
    /** 测试/ SDK 可传密文；桌面缺省经主进程原生文件选择器读取。 */
    contents?: string;
  }) => ProfileBackupImportResult;
  'profileState:listVersions': (profileId: Uuid) => ProfileStateVersionList;
  /** 运行中捕获实时状态；空闲环境复制当前加密快照为新版本。 */
  'profileState:checkpoint': (profileId: Uuid) => ProfileStateVersion;
  'profileState:restore': (input: {
    profileId: Uuid;
    versionId: Uuid;
    confirmed: boolean;
  }) => ProfileStateRestoreResult;
  'profileState:listCloud': (profileId: Uuid) => ProfileStateSyncDescriptor[];
  'profileState:upload': (profileId: Uuid) => ProfileStateSyncUploadResult;
  'profileState:restoreCloud': (input: {
    profileId: Uuid;
    deviceId: Uuid;
    stateGeneration: number;
    confirmed: boolean;
  }) => ProfileStateCloudRestoreResult;
  'workspace:exportBackup': (input: {
    passphrase: string;
    /** 默认不包含 Cookie、站点数据、标签页与历史记录。 */
    includeLoginState: boolean;
  }) => WorkspaceBackupExportResult;
  'workspace:previewBackup': (input: {
    passphrase: string;
    /** 测试/ SDK 可传密文；桌面缺省经主进程原生文件选择器读取。 */
    contents?: string;
  }) => WorkspaceBackupPreviewResult;
  'workspace:restoreBackup': (input: {
    /** 由预览通道签发的一次性短期凭据，避免再次选择文件或重复输入口令。 */
    ticket: string;
    replaceLocal: boolean;
  }) => WorkspaceBackupRestoreResult;

  /** 预览画像；传 proxyId 时时区/语言/地理自动跟随代理出口（T9），显式 overrides 优先。 */
  'fingerprint:preview': (input: {
    seed: string;
    proxyId?: Uuid;
    proxyUpstreamIds?: Uuid[];
    proxyUpstreamId?: Uuid;
    platform?: Platform | 'host';
    overrides?: Partial<FingerprintProfile>;
  }) => FingerprintProfile;
  'fingerprint:audit': (id: Uuid) => {
    consistent: boolean;
    issues: string[];
    /** 不一定阻断启动的高风险组合，例如 v1 画像中的 Rosetta x86 + Apple GPU。 */
    warnings?: string[];
  };
  /** 为已保存环境重新生成随机核心画像；地理纠偏项由主进程保留。 */
  'fingerprint:rotate': (profileId: Uuid) => BrowserProfile;
  /** 实时读取主代理出口并生成可确认的地理纠偏项，不直接修改环境。 */
  'fingerprint:resolveProxyOverrides': (input: {
    proxyId: Uuid;
    proxyUpstreamIds?: Uuid[];
    proxyUpstreamId?: Uuid;
  }) => FingerprintEnvironmentOverrides;
  'audit:list': (query?: LocalAuditQuery) => LocalAuditEvent[];

  'kernel:getStatus': () => KernelRuntimeStatus;
  'kernel:configure': (input: KernelRuntimeConfig) => KernelRuntimeStatus;
  'kernelDistribution:status': () => KernelDistributionStatus;
  'kernelDistribution:install': () => KernelPackageInstallResult;
  'kernelDistribution:activate': (input: { version: string }) => KernelDistributionStatus;
  'kernelUpdate:getState': () => KernelUpdateState;
  'kernelUpdate:check': (input?: KernelUpdateCheckInput) => KernelUpdateState;
  'kernelUpdate:download': (input: KernelUpdateVersionInput) => KernelUpdateState;
  'kernelUpdate:cancel': () => KernelUpdateState;
  'kernelUpdate:installPending': () => KernelUpdateState;
  'kernelUpdate:retry': (input: KernelUpdateVersionInput) => KernelUpdateState;

  'proxy:list': () => ProxyCredential[];
  'proxy:upsert': (input: ProxyCredentialInput) => ProxyCredential;
  /** 仅用户编辑单条代理时按需返回明文；列表和事件不包含密码。 */
  'proxy:revealSecret': (id: Uuid) => string | undefined;
  'proxy:delete': (id: Uuid) => void;
  'proxy:deleteMany': (input: {
    proxyIds: Uuid[];
  }) => Array<Result<{ proxyId: Uuid }, ErrorPayload>>;
  'proxy:check': (id: Uuid) => ProxyHealth;
  'proxy:checkMany': (input: ProxyCheckManyInput) => Array<Result<ProxyHealth, ErrorPayload>>;
  'proxy:checkRoute': (input: ProxyRouteCheckInput) => ProxyHealth;
  /** 检测表单中的临时连接参数，不保存代理；密码只经主进程解封/使用。 */
  'proxy:checkDraft': (input: ProxyCredentialInput) => ProxyHealth;
  'proxy:importBulk': (input: { text: string; format: 'line' | 'csv' }) => ProxyCredential[];
  'clashVerge:listNodes': () => ClashVergeNode[];
  'clashVerge:selectNode': (nodeName: string) => ProxyCredential;

  'account:listWorkspace': () => AccountWorkspaceList;
  'account:list': (profileId: Uuid) => AccountCredential[];
  'account:listDeleted': (profileId: Uuid) => AccountCredential[];
  'account:upsert': (input: AccountCredentialInput) => AccountCredential;
  'account:delete': (id: Uuid) => void;
  'account:restore': (id: Uuid) => AccountCredential;
  'account:deletePermanently': (id: Uuid) => void;
  /** 仅主进程短暂解密并填充；返回值不包含用户名或密码。 */
  'account:autofill': (input: { id: Uuid; submit?: boolean }) => AccountAutofillResult;
  'passkey:list': (accountId: Uuid) => PasskeyCredentialInfo[];
  /** 在所属环境的匹配网站完成一次真实 WebAuthn 创建；私钥仅保留在主进程。 */
  'passkey:register': (input: { accountId: Uuid }) => PasskeyCredentialInfo;
  'passkey:cancelRegistration': (input: { accountId: Uuid }) => void;
  'passkey:delete': (input: { id: Uuid }) => void;

  'rpa:list': () => RpaWorkflow[];
  'rpa:save': (input: RpaWorkflowInput) => RpaWorkflow;
  'rpa:delete': (id: Uuid) => void;
  /** 只运行主进程按 ID 重新读取的已保存版本，渲染载荷不能替换工作流内容或归属。 */
  'rpa:run': (input: RpaRunInput) => RpaRun[];
  'rpa:startRecording': (input: { profileId: Uuid; startUrl: string }) => RpaRecordingState;
  'rpa:stopRecording': (profileId: Uuid) => RpaRecordingResult;
  'rpa:setSchedule': (input: RpaScheduleInput) => RpaSchedule;
  'rpa:listSchedules': () => RpaSchedule[];
  'rpa:get': (runId: Uuid) => RpaRun;
  'rpa:listRuns': (input?: { limit?: number }) => RpaRun[];
  'rpa:cancel': (runId: Uuid) => void;
  'rpa:openArtifact': (input: { runId: Uuid; uri: string }) => void;

  'lankunAgent:getStatus': () => LankunAgentStatus;
  'lankunAgent:setEnabled': (input: LankunAgentEnabledInput) => LankunAgentStatus;
  'lankunAgent:enroll': (input: LankunAgentEnrollInput) => LankunAgentStatus;
  'lankunAgent:setAcceptingJobs': (
    input: LankunAgentAcceptingInput,
  ) => LankunAgentStatus;
  'lankunAgent:unbind': () => LankunAgentStatus;

  'storeGovernance:get': (profileId: Uuid) => ProfileGovernance;
  'storeGovernance:save': (input: ProfileGovernanceInput) => ProfileGovernance;
  'additionalAccount:list': (profileId: Uuid) => AdditionalAccount[];
  'additionalAccount:upsert': (input: AdditionalAccountInput) => AdditionalAccount;
  'additionalAccount:delete': (input: { profileId: Uuid; accountId: Uuid }) => void;
  'proxy:listBoundProfiles': (proxyId: Uuid) => { profiles: BoundProfileBrief[]; count: number };
  'proxy:bindProfiles': (input: BindProfilesToProxyInput) => BindProfilesToProxyResult;
  'storeGrant:listByProfile': (profileId: Uuid) => ProfileGrant[];
  'storeGrant:grantMembers': (input: GrantMembersToProfileInput) => ProfileGrant[];
  'storeGrant:listByMember': (userId: Uuid) => ProfileGrant[];
  'storeGrant:grantProfiles': (input: GrantProfilesToMemberInput) => ProfileGrant[];
  'profile:getBatchImportTemplate': () => string;
  'profile:validateBatchImport': (input: { rows: BatchImportRow[] }) => BatchValidationReport;
  'profile:commitBatchImport': (input: { rows: BatchImportRow[] }) => BatchImportCommitResult;
  'profile:importCookies': (input: ProfileCookieImportInput) => ProfileCookieImportResult;
  'profile:exportCookies': (profileId: Uuid) => ProfileCookieExportResult;
  'profile:clearCookies': (profileId: Uuid) => ProfileClearCookiesResult;
  'profile:clearSiteData': (input: ProfileClearSiteDataInput) => ProfileClearSiteDataResult;
  'profile:openUrl': (input: ProfileOpenUrlInput) => ProfileOpenUrlResult;
  'profile:clearCache': (input: ProfileClearCacheInput) => ProfileClearCacheResult;
  'profile:clone': (input: ProfileCloneInput) => ProfileCloneResult;
  'profile:transfer': (input: ProfileTransferInput) => BrowserProfile;

  'securityPolicy:get': () => TeamSecurityPolicy;
  'securityPolicy:save': (input: TeamSecurityPolicy) => TeamSecurityPolicy;
  'deviceApproval:list': () => DeviceApprovalItem[];
  'deviceApproval:decide': (input: { approvalId: Uuid; decision: 'approved' | 'rejected' }) => void;
  'member:handover': (input: { fromUserId: Uuid; toUserId: Uuid }) => MemberHandoverResult;

  'teamBookmark:list': () => TeamBookmark[];
  'teamBookmark:save': (input: Omit<TeamBookmark, 'id' | 'updatedAt'> & { id?: Uuid }) => TeamBookmark;
  'teamBookmark:delete': (bookmarkId: Uuid) => void;
  'teamExtension:list': () => TeamExtension[];
  'teamExtension:save': (input: Omit<TeamExtension, 'id' | 'updatedAt'> & { id?: Uuid }) => TeamExtension;
  'teamExtension:delete': (extensionId: Uuid) => void;
  'profileLock:get': (profileId: Uuid) => ProfileLockState;
  'profileLock:set': (input: { profileId: Uuid; locked: boolean; reason: string }) => ProfileLockState;
  'tempGrant:list': (profileId: Uuid) => ProfileTempGrant[];
  'tempGrant:create': (input: { profileId: Uuid; userId: Uuid; reason: string; durationMinutes: number }) => ProfileTempGrant;
  'profile:listProxyHistory': (profileId: Uuid) => ProxyHistoryRecord[];

  'deviceMarket:catalog': (input?: { platform?: string }) => DeviceMarketSKU[];
  'deviceMarket:listOrders': () => DeviceMarketOrder[];
  'deviceMarket:purchase': (input: { skuCode: string; months: number; quantity: number; autoRenew: boolean }) => DeviceMarketOrder;
  'deviceMarket:renewProxy': (input: { proxyId: Uuid; months: number }) => { expiresAt: IsoDateTime };

  'app:exportDiagnostics': () => DiagnosticsBundleResult;
  'app:uploadDiagnostics': (input?: DiagnosticsUploadInput) => DiagnosticsUploadResult;
  'app:info': () => { version: string; kernelVersion?: string; platform: string };
}

export type IpcChannel = keyof IpcApi;
export type IpcRequest<C extends IpcChannel> = Parameters<IpcApi[C]>[0];
export type IpcResponse<C extends IpcChannel> = ReturnType<IpcApi[C]>;

/** 主进程 → 渲染进程 的单向事件推送。 */
export interface IpcEvents {
  'auth:sessionChanged': { session?: AuthSessionInfo };
  'configurationBinding:changed': LocalConfigurationBindingView;
  'profile:status': { profileId: Uuid; status: BrowserProfile['status']; detail?: string };
  'proxy:health': ProxyHealth;
  'proxy:latency': ProxyHealth;
  'proxy:routeChanged': ProfileProxyStatus;
  'rpa:progress': { runId: Uuid; step: string; percent: number };
  'sync:progress': { profileId: Uuid; percent: number };
  'kernelUpdate:stateChanged': KernelUpdateState;
  'lankunAgent:statusChanged': LankunAgentStatus;
  'app:toast': { level: 'info' | 'warn' | 'error'; message: string };
}

export type IpcEventName = keyof IpcEvents;

export const IPC_CHANNELS: IpcChannel[] = [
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
  'organization:getContext',
  'organization:listPendingInvitations',
  'organization:create',
  'organization:acceptInvitation',
  'organization:listMembers',
  'organization:inviteMember',
  'organization:updateMember',
  'organization:setMemberStatus',
  'organization:removeMember',
  'organization:revokeInvitation',
  'configurationBinding:getStatus',
  'configurationBinding:bindCurrentWorkspace',
  'configurationBinding:unbindCurrentWorkspace',
  'configurationBinding:retry',
  'sync:getStatus',
  'sync:now',
  'sync:restore',
  'profile:list',
  'profile:get',
  'profile:reorder',
  'profile:create',
  'profileGroup:list',
  'profileGroup:save',
  'profileGroup:delete',
  'profile:createMany',
  'profile:update',
  'profile:updateMany',
  'profile:prepareKernelUpgrade',
  'profile:commitKernelUpgrade',
  'profile:delete',
  'profile:restore',
  'profile:deletePermanent',
  'platformPolicy:list',
  'profile:switchSite',
  'profile:launch',
  'profile:getProxyStatus',
  'profile:checkProxyChain',
  'profile:checkProxyChainMany',
  'profile:restorePrimaryProxy',
  'profile:listProxyResourceRoutes',
  'profile:upsertProxyResourceRoute',
  'profile:deleteProxyResourceRoute',
  'profile:launchMany',
  'profile:close',
  'profile:listDownloads',
  'profile:showDownloadInFolder',
  'profile:openDownloadsFolder',
  'profile:openDownloadsPage',
  'profile:openNotificationSettings',
  'profile:closeMany',
  'profile:export',
  'profile:exportInventory',
  'profile:import',
  'profileState:listVersions',
  'profileState:checkpoint',
  'profileState:restore',
  'profileState:listCloud',
  'profileState:upload',
  'profileState:restoreCloud',
  'workspace:exportBackup',
  'workspace:previewBackup',
  'workspace:restoreBackup',
  'fingerprint:preview',
  'fingerprint:audit',
  'fingerprint:rotate',
  'fingerprint:resolveProxyOverrides',
  'audit:list',
  'kernel:getStatus',
  'kernel:configure',
  'kernelDistribution:status',
  'kernelDistribution:install',
  'kernelDistribution:activate',
  'kernelUpdate:getState',
  'kernelUpdate:check',
  'kernelUpdate:download',
  'kernelUpdate:cancel',
  'kernelUpdate:installPending',
  'kernelUpdate:retry',
  'proxy:list',
  'proxy:upsert',
  'proxy:revealSecret',
  'proxy:delete',
  'proxy:deleteMany',
  'proxy:check',
  'proxy:checkMany',
  'proxy:checkRoute',
  'proxy:checkDraft',
  'proxy:importBulk',
  'clashVerge:listNodes',
  'clashVerge:selectNode',
  'account:listWorkspace',
  'account:list',
  'account:listDeleted',
  'account:upsert',
  'account:delete',
  'account:restore',
  'account:deletePermanently',
  'account:autofill',
  'passkey:list',
  'passkey:register',
  'passkey:cancelRegistration',
  'passkey:delete',
  'rpa:list',
  'rpa:save',
  'rpa:delete',
  'rpa:run',
  'rpa:startRecording',
  'rpa:stopRecording',
  'rpa:setSchedule',
  'rpa:listSchedules',
  'rpa:get',
  'rpa:listRuns',
  'rpa:cancel',
  'rpa:openArtifact',
  'lankunAgent:getStatus',
  'lankunAgent:setEnabled',
  'lankunAgent:enroll',
  'lankunAgent:setAcceptingJobs',
  'lankunAgent:unbind',
  'storeGovernance:get',
  'storeGovernance:save',
  'additionalAccount:list',
  'additionalAccount:upsert',
  'additionalAccount:delete',
  'proxy:listBoundProfiles',
  'proxy:bindProfiles',
  'storeGrant:listByProfile',
  'storeGrant:grantMembers',
  'storeGrant:listByMember',
  'storeGrant:grantProfiles',
  'profile:getBatchImportTemplate',
  'profile:validateBatchImport',
  'profile:commitBatchImport',
  'profile:importCookies',
  'profile:exportCookies',
  'profile:clearCookies',
  'profile:clearSiteData',
  'profile:openUrl',
  'profile:clearCache',
  'profile:clone',
  'profile:transfer',
  'securityPolicy:get',
  'securityPolicy:save',
  'deviceApproval:list',
  'deviceApproval:decide',
  'member:handover',
  'teamBookmark:list',
  'teamBookmark:save',
  'teamBookmark:delete',
  'teamExtension:list',
  'teamExtension:save',
  'teamExtension:delete',
  'profileLock:get',
  'profileLock:set',
  'tempGrant:list',
  'tempGrant:create',
  'profile:listProxyHistory',
  'deviceMarket:catalog',
  'deviceMarket:listOrders',
  'deviceMarket:purchase',
  'deviceMarket:renewProxy',
  'app:exportDiagnostics',
  'app:uploadDiagnostics',
  'app:info',
];

export const IPC_EVENTS: IpcEventName[] = [
  'auth:sessionChanged',
  'configurationBinding:changed',
  'profile:status',
  'proxy:health',
  'proxy:latency',
  'proxy:routeChanged',
  'rpa:progress',
  'sync:progress',
  'kernelUpdate:stateChanged',
  'lankunAgent:statusChanged',
  'app:toast',
];
