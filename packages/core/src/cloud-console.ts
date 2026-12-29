import type {
  BrowserProfile,
  FingerprintProfile,
  IsoDateTime,
  KernelType,
  Platform,
  ProxyFailoverPolicy,
  ProxyHealth,
  ProxyProtocol,
  ProxyResourceRoute,
  RpaWorkflow,
  Uuid,
} from './types.js';
import type { ProfileAppearance } from './profile-appearance.js';

/** 云端资源归属作用域：统一兼容个人工作区与团队组织，对应计费主体 BillingOwner。 */
export type CloudOwnerType = 'personal' | 'organization';

export interface CloudOwnerScope {
  ownerType: CloudOwnerType;
  ownerId: Uuid;
}

/** 代理来源：byo 为用户自带代理，managed 为未来平台售卖/托管的云端设备。 */
export type CloudProxySource = 'byo' | 'managed';

/** 环境计费态：套餐到期后冻结新建与启动，绝不删除历史数据。 */
export type CloudBillingStatus = 'active' | 'frozen';

export interface CloudProfileGroup {
  id: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  name: string;
  color?: string;
  sortOrder: number;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface CloudProfileGroupInput {
  id?: Uuid;
  name: string;
  color?: string;
  sortOrder?: number;
}

export interface CloudProxy {
  id: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  label: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  hasSecret: boolean;
  /** 平台托管设备可隐藏密码，禁止 Web 端回显明文或修改连接串。 */
  source: CloudProxySource;
  secretVisible: boolean;
  expiresAt?: IsoDateTime;
  providerRef?: string;
  provider: 'manual' | 'clash-verge';
  externalRef?: string;
  tags: string[];
  lastHealth?: ProxyHealth;
  lastCheckedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface CloudProxyInput {
  id?: Uuid;
  label: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
  provider?: 'manual' | 'clash-verge';
  externalRef?: string;
  /** 仅用于 clash-verge 跨机器同步：单节点配置 JSON，服务端信封加密保存，Web 层永不读明文。 */
  clashNodeConfig?: string;
  tags?: string[];
  source?: CloudProxySource;
  secretVisible?: boolean;
  expiresAt?: IsoDateTime;
  providerRef?: string;
}

export type CloudLeaseStatus = 'active' | 'revoked';

export interface CloudProfileLease {
  profileId: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  holderUserId: Uuid;
  holderDisplayName: string;
  holderDeviceId: Uuid;
  holderDeviceName: string;
  profileRevision: number;
  acquiredAt: IsoDateTime;
  heartbeatAt: IsoDateTime;
  expiresAt: IsoDateTime;
  status: CloudLeaseStatus;
}

export interface CloudProfile {
  id: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  groupId?: Uuid;
  name: string;
  notes?: string;
  platformTag?: string;
  platformSiteId?: string;
  tags: string[];
  favorite: boolean;
  displayOrder: number;
  kernel: KernelType;
  kernelVersion?: string;
  fingerprint: FingerprintProfile;
  appearance?: ProfileAppearance;
  startupUrls: string[];
  proxyId?: Uuid;
  proxyUpstreamIds: Uuid[];
  backupProxyId?: Uuid;
  backupProxyUpstreamIds: Uuid[];
  proxyFailover?: ProxyFailoverPolicy;
  proxyResourceRoutes: ProxyResourceRoute[];
  revision: number;
  billingStatus: CloudBillingStatus;
  lease?: CloudProfileLease;
  latestStateGeneration?: number;
  lastUsedAt?: IsoDateTime;
  deletedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface CloudProfileCreateInput {
  id?: Uuid;
  name: string;
  groupId?: Uuid;
  notes?: string;
  platformTag?: string;
  platformSiteId?: string;
  tags?: string[];
  favorite?: boolean;
  kernel?: KernelType;
  kernelVersion?: string;
  platform?: Platform;
  seed?: string;
  fingerprint: FingerprintProfile;
  appearance?: ProfileAppearance;
  startupUrls?: string[];
  proxyId?: Uuid;
  proxyUpstreamIds?: Uuid[];
  backupProxyId?: Uuid;
  backupProxyUpstreamIds?: Uuid[];
  proxyFailover?: ProxyFailoverPolicy;
  proxyResourceRoutes?: ProxyResourceRoute[];
}

export interface CloudProfilePatchInput {
  name?: string;
  groupId?: Uuid | null;
  notes?: string;
  platformTag?: string;
  platformSiteId?: string;
  tags?: string[];
  favorite?: boolean;
  displayOrder?: number;
  kernelVersion?: string;
  fingerprint?: FingerprintProfile;
  appearance?: ProfileAppearance;
  startupUrls?: string[];
  proxyId?: Uuid | null;
  proxyUpstreamIds?: Uuid[];
  backupProxyId?: Uuid | null;
  backupProxyUpstreamIds?: Uuid[];
  proxyFailover?: ProxyFailoverPolicy;
  proxyResourceRoutes?: ProxyResourceRoute[];
}

export interface CloudAccount {
  id: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  profileId: Uuid;
  label: string;
  siteOrigin: string;
  /** 仅脱敏展示；明文密码和 TOTP 密钥永不经由列表接口回传 Web。 */
  usernameMasked: string;
  hasPassword: boolean;
  hasTotp: boolean;
  hasPasskey: boolean;
  lastAutofilledAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface CloudAccountInput {
  id?: Uuid;
  profileId: Uuid;
  label: string;
  siteOrigin: string;
  username?: string;
  password?: string;
  totpSecret?: string;
}

export interface CloudRpaWorkflow {
  id: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  name: string;
  description?: string;
  version: number;
  definition: Omit<RpaWorkflow, 'id' | 'name' | 'createdAt' | 'updatedAt'>;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface CloudRpaWorkflowInput {
  id?: Uuid;
  name: string;
  description?: string;
  definition: Omit<RpaWorkflow, 'id' | 'name' | 'createdAt' | 'updatedAt'>;
}

export interface CloudAuditEvent {
  id: Uuid;
  ownerType: CloudOwnerType;
  ownerId: Uuid;
  actorUserId?: Uuid;
  actorDisplayName: string;
  action: string;
  targetType: string;
  targetId?: Uuid;
  detail: string;
  metadata?: Record<string, unknown>;
  prevHash: string;
  eventHash: string;
  createdAt: IsoDateTime;
}

export interface LaunchTicketResult {
  profileId: Uuid;
  launchTicket: string;
  expiresAt: IsoDateTime;
}

export interface ResolvedLaunchProxy {
  id: Uuid;
  label: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
  provider: 'manual' | 'clash-verge';
  externalRef?: string;
  /** 解封后的 Clash 单节点配置 JSON（仅主进程/本地引擎通过一次性票据获取）。 */
  clashNodeConfig?: string;
  source: CloudProxySource;
}

/** 仅由本地引擎凭一次性 launchTicket 向服务端兑换，Web 端永不接触其中的解密代理凭据。 */
export interface CloudLaunchBundle {
  profile: CloudProfile;
  resolvedProxies: Record<Uuid, ResolvedLaunchProxy>;
  leaseToken: string;
  leaseExpiresAt: IsoDateTime;
  latestStateGeneration: number;
}

export interface LeaseHeartbeatResult {
  profileId: Uuid;
  status: CloudLeaseStatus;
  expiresAt: IsoDateTime;
  configOutdated: boolean;
  latestRevision: number;
}

export interface AutofillTicketResult {
  accountId: Uuid;
  profileId: Uuid;
  autofillTicket: string;
  expiresAt: IsoDateTime;
}

export interface ProbeTicketResult {
  proxyId: Uuid;
  probeTicket: string;
  expiresAt: IsoDateTime;
}

export interface ProfileHealthCheckTicketResult {
  profileId: Uuid;
  checkTicket: string;
  expiresAt: IsoDateTime;
}

/** 仅由本地引擎凭一次性 checkTicket 向服务端兑换，用于设备多跳链路与指纹体检（不抢占租约）。 */
export interface CloudProfileHealthCheckBundle {
  profile: CloudProfile;
  resolvedProxies: Record<Uuid, ResolvedLaunchProxy>;
  /** 代理节点过期或缺失时按 proxyId 记录错误，避免单节点异常阻断整台设备体检。 */
  proxyErrors?: Record<Uuid, string>;
}

export type ProfileHealthCheckStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface ProfileGeoAlignmentResult {
  status: 'aligned' | 'mismatch' | 'skipped';
  fingerprintTimezone: string;
  exitTimezone?: string;
  exitCountry?: string;
  exitCountryCode?: string;
  distanceKm?: number;
  maxDistanceKm?: number;
  detail?: string;
}

export interface ProfileHealthCheckIssue {
  severity: 'error' | 'warn';
  code: string;
  message: string;
}

export interface ProfileHealthCheckReport {
  profileId: Uuid;
  checkedAt: IsoDateTime;
  status: ProfileHealthCheckStatus;
  summary: string;
  directMode: boolean;
  primary?: ProxyHealth;
  backup?: ProxyHealth;
  primaryUpstreams?: ProxyHealth[];
  backupUpstreams?: ProxyHealth[];
  geoAlignment: ProfileGeoAlignmentResult;
  fingerprintAudit: {
    consistent: boolean;
    issues: string[];
  };
  issues: ProfileHealthCheckIssue[];
}

export interface LocalMigrationSummary {
  hasLegacyData: boolean;
  alreadyMigratedAt?: IsoDateTime;
  profileCount: number;
  groupCount: number;
  proxyCount: number;
  accountCount: number;
  storageStateCount: number;
}

export interface LocalMigrationResult {
  importedProfiles: number;
  importedGroups: number;
  importedProxies: number;
  importedAccounts: number;
  uploadedStates: number;
  migratedAt: IsoDateTime;
}

export interface CloudProfileStateMeta {
  profileId: Uuid;
  generation: number;
  deviceId: Uuid;
  deviceName: string;
  reason: 'close' | 'manual' | 'restore';
  cookieCount: number;
  originCount: number;
  opfsFileCount: number;
  openTabCount: number;
  plaintextBytes: number;
  capturedAt: IsoDateTime;
}

/** 将云端 CloudProfile 映射为本地 BrowserKernel 可直接启动的 BrowserProfile 结构。 */
export function toRuntimeBrowserProfile(
  profile: CloudProfile,
  userDataDir: string,
): BrowserProfile {
  return {
    id: profile.id,
    workspaceId: profile.ownerId,
    orgId: profile.ownerId,
    ownerId: profile.ownerId,
    sharedWith: [],
    groupId: profile.groupId,
    name: profile.name,
    notes: profile.notes,
    platformTag: profile.platformTag,
    platformSiteId: profile.platformSiteId,
    tags: [...profile.tags],
    favorite: profile.favorite,
    displayOrder: profile.displayOrder,
    kernel: profile.kernel,
    kernelVersion: profile.kernelVersion,
    fingerprint: profile.fingerprint,
    appearance: profile.appearance,
    proxyId: profile.proxyId,
    proxyUpstreamIds: [...profile.proxyUpstreamIds],
    proxyUpstreamId: profile.proxyUpstreamIds[profile.proxyUpstreamIds.length - 1],
    backupProxyId: profile.backupProxyId,
    backupProxyUpstreamIds: [...profile.backupProxyUpstreamIds],
    backupProxyUpstreamId:
      profile.backupProxyUpstreamIds[profile.backupProxyUpstreamIds.length - 1],
    proxyFailover: profile.proxyFailover,
    startupUrls: [...profile.startupUrls],
    storage: { userDataDir },
    status: 'idle',
    lastUsedAt: profile.lastUsedAt,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}
