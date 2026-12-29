import type { ErrorCode } from './errors.js';
import type { ProfileAppearance } from './profile-appearance.js';
import type { ProfileProvisioningMode } from './profile-provisioning.js';
export { FREE_CUSTOM_PROFILE_LIMIT, type ProfileProvisioningMode } from './profile-provisioning.js';
import type { Permission } from './organization.js';
import type {
  FingerprintInjectionVersion,
  FingerprintPortraitVersion,
} from './fingerprint-version.js';

export * from './organization.js';

/** ShadowEdge 核心领域契约。所有跨包数据结构以此为唯一事实来源。 */

export type Uuid = string;
export type IsoDateTime = string;

/** 平台支持的桌面运行环境。 */
export type Platform = 'windows' | 'macos' | 'linux';

/** 浏览器内核类型。Chromium 为自研补丁内核，其余为兼容驱动。 */
export type KernelType = 'chromium-patched' | 'chromium-cdp' | 'firefox-gecko';

// ---------------------------------------------------------------------------
// 指纹画像
// ---------------------------------------------------------------------------

export type NoiseMode = 'off' | 'noise' | 'block' | 'real';

export interface GeoCoordinates {
  latitude: number;
  longitude: number;
}

export interface FingerprintProfile {
  /** 生成此画像的不可变 UA/UA-CH 素材快照版本，审计必须加载同一版本。 */
  catalogVersion: string;
  /** 画像生成规则版本；历史数据缺省为 v1，不能静默套用新的派生规则。 */
  portraitVersion?: FingerprintPortraitVersion;
  /** 画像种子。相同种子必须产出完全一致的指纹，保证环境可复现。 */
  seed: string;
  platform: Platform;
  userAgent: string;
  /** 与 UA 严格一致的 Client Hints，避免高低熵字段互相打脸。 */
  userAgentData: {
    brands: Array<{ brand: string; version: string }>;
    platform: string;
    platformVersion: string;
    architecture: string;
    bitness: string;
    model: string;
    fullVersion: string;
    mobile: boolean;
  };
  screen: {
    width: number;
    height: number;
    availWidth: number;
    availHeight: number;
    colorDepth: number;
    pixelRatio: number;
  };
  viewport: { width: number; height: number };
  languages: string[];
  timezone: string;
  /** 由代理出口 IP 推导，与 timezone/languages 必须自洽。 */
  geolocation?: GeoCoordinates & { accuracy: number };
  hardware: {
    deviceMemoryGb: number;
    hardwareConcurrency: number;
    maxTouchPoints: number;
  };
  webgl: {
    vendor: string;
    renderer: string;
    /** GPU 参数噪声强度，0 表示直通真实值。 */
    noise: NoiseMode;
  };
  canvas: NoiseMode;
  audio: NoiseMode;
  clientRects: NoiseMode;
  fonts: { mode: 'whitelist' | 'real'; families: string[] };
  webrtc: { mode: 'replace' | 'disable' | 'real'; publicIp?: string };
  media: { audioInputs: number; videoInputs: number; audioOutputs: number };
  battery?: { charging: boolean; level: number };
  /** 需要屏蔽的浏览器特性，用于降低自动化痕迹。 */
  disabledFeatures: string[];
}

// ---------------------------------------------------------------------------
// 代理
// ---------------------------------------------------------------------------

export type ProxyProtocol = 'http' | 'https' | 'socks5' | 'ssh' | 'wireguard';

export interface ClashVergeNode {
  name: string;
  type: string;
}

export interface ProxyCredential {
  id: Uuid;
  /** 本地工作区归属；可选仅用于兼容 U1.4 之前的持久化记录。 */
  workspaceId?: Uuid;
  orgId: Uuid;
  label: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  /** 加密后的密码引用，明文只在内核进程内解封。 */
  secretRef?: string;
  /** 动态住宅代理的会话保持参数。 */
  stickySession?: { key: string; ttlSeconds: number };
  /** 可选前置代理，用于“本地代理 → 国外静态出口”固定双跳链路。 */
  /** @deprecated 仅用于读取和迁移旧代理链；新配置保存在 BrowserProfile。 */
  upstreamId?: Uuid;
  /** manual 为普通代理；clash-verge 仅保存节点引用，不保存订阅凭据。 */
  provider?: 'manual' | 'clash-verge';
  /** Clash Verge 节点名称；启动时从用户当前配置解析最新节点参数。 */
  externalRef?: string;
  tags: string[];
}

/** 渲染层只提交代理连接字段；工作区与组织归属由主进程从当前上下文派生。 */
export type ProxyCredentialInput = Omit<ProxyCredential, 'workspaceId' | 'orgId'> & {
  password?: string;
};

export interface ProxyHealth {
  proxyId: Uuid;
  checkedAt: IsoDateTime;
  reachable: boolean;
  latencyMs?: number;
  exitIp?: string;
  geo?: {
    country: string;
    countryCode?: string;
    region?: string;
    city?: string;
    timezone?: string;
    asn?: string;
    latitude?: number;
    longitude?: number;
  };
  /** IP 质量画像；未完成的检测必须显式为 unknown，不能用 false 冒充安全。 */
  risk?: {
    status: 'clear' | 'caution' | 'high' | 'unknown';
    score?: number;
    isDatacenter?: boolean;
    isProxy?: boolean;
    blacklistStatus: 'clear' | 'listed' | 'unknown';
    sources: Array<{
      id: 'spamhaus-zen' | 'spamcop';
      status: 'clear' | 'listed' | 'unknown';
      detail?: string;
    }>;
  };
  /** 仅表示读取缓存的方式；过期缓存不会返回，也不会用于启动闸门。 */
  cache?: { hit: boolean; cachedAt: IsoDateTime; expiresAt: IsoDateTime };
  error?: string;
}

/** 完整检测用于出口画像；延迟检测只验证隧道和一次 HTTP 响应。 */
export type ProxyCheckMode = 'full' | 'latency';

/** 按环境中的实际主备/前置关系检测一条已保存线路。 */
export interface ProxyRouteCheckInput {
  proxyId: Uuid;
  /** 旧版单前置；新调用使用 upstreamIds。 */
  upstreamId?: Uuid;
  /** 按流量入口 → 出口前一跳排序，不含 proxyId。 */
  upstreamIds?: Uuid[];
  mode?: ProxyCheckMode;
}

export interface ProxyCheckManyInput {
  proxyIds: Uuid[];
  mode?: ProxyCheckMode;
}

// ---------------------------------------------------------------------------
// 浏览器环境（Profile）
// ---------------------------------------------------------------------------

export interface ManagedDeviceBinding {
  orderId: Uuid;
  skuCode: string;
  /** 面向用户的设备地区/套餐展示名，例如「美国静态住宅」。 */
  region: string;
  expiresAt: IsoDateTime;
  autoRenew: boolean;
}

export interface BrowserProfile {
  id: Uuid;
  /** 工作区内由用户维护的排列顺序；与环境更新时间和运行状态无关。 */
  displayOrder?: number;
  /** 本地工作区归属；可选仅用于兼容 U1.4 之前的持久化记录。 */
  workspaceId?: Uuid;
  orgId: Uuid;
  name: string;
  /** 本地实例图标与任务栏短名称，不属于浏览器指纹。 */
  appearance?: ProfileAppearance;
  /** 业务平台标识，如 amazon / shopee / tiktok，用于加载平台专用策略。 */
  platformTag?: string;
  /** 已选择的内置站点；独立持久化，不能靠可能被编辑的启动 URL 猜测。 */
  platformSiteId?: string;
  /** 云端 Lankun/JUNJIE Profile ID；仅用于可靠绑定，不能从实例名推断。 */
  lankunProfileId?: string;
  /** TikTok 店铺与地区绑定；旧别名 shopId/region 与规范字段同时暴露。 */
  tiktokShopId?: string;
  shopRegion?: string;
  shopId?: string;
  region?: string;
  /** 创建或显式切换站点时固定的策略目录快照，不随默认目录升级。 */
  platformPolicyVersion?: string;
  groupId?: Uuid;
  /** 用户自定义管理标签，仅用于本地筛选与批量管理，不进入浏览器指纹。 */
  tags: string[];
  /** 用户标记的常用环境；只用于管理视图，不进入浏览器指纹。旧记录缺省为 false。 */
  favorite?: boolean;
  /** 多开设置：true 允许同环境多开/并发协作，false 禁止多开。旧记录缺省为 true。 */
  allowMultiOpen?: boolean;
  /** 环境供应模式：managed 为系统托管设备（独享代理+自动指纹），custom 为用户自定义。旧记录缺省为 custom。 */
  provisioningMode?: ProfileProvisioningMode;
  /** 托管模式绑定的云端独享设备元数据；仅 provisioningMode === 'managed' 时存在。 */
  managedDevice?: ManagedDeviceBinding;
  /** 回收站时间；缺省表示正常环境。永久删除前保留本地数据。 */
  deletedAt?: IsoDateTime;
  kernel: KernelType;
  /** 签名分发内核的固定版本；不随全局激活版本自动漂移。开发路径模式可为空。 */
  kernelVersion?: string;
  /** 内核灰度克隆来源；只有该克隆通过探针并人工确认后才能升级原环境。 */
  kernelUpgradeSourceId?: Uuid;
  /** 环境创建时固定的注入算法；旧记录缺省按 v1 读取，普通应用升级不得改写。 */
  injectionVersion?: FingerprintInjectionVersion;
  fingerprint: FingerprintProfile;
  proxyId?: Uuid;
  /** 主链路前置，按流量入口 → 出口前一跳排序；不含 proxyId。 */
  proxyUpstreamIds?: Uuid[];
  /** 旧版单前置，始终等于 proxyUpstreamIds 的最后一项（最靠近出口）。 */
  proxyUpstreamId?: Uuid;
  /** 主代理无法建连时的备用出口；临时决策不持久化，固定资源规则独立保存。 */
  backupProxyId?: Uuid;
  /** 备用链路前置，顺序规则同 proxyUpstreamIds。 */
  backupProxyUpstreamIds?: Uuid[];
  /** 旧版单前置，始终等于 backupProxyUpstreamIds 的最后一项。 */
  backupProxyUpstreamId?: Uuid;
  proxyFailover?: ProxyFailoverPolicy;
  /** 环境归属人；转让需走审计流程。 */
  ownerId: Uuid;
  /** 被授权协作的成员，实现同环境多人接力而不共享密码。 */
  sharedWith: Array<{ memberId: Uuid; permissions: Permission[] }>;
  storage: {
    /** 本地用户数据目录，按环境隔离。 */
    userDataDir: string;
  };
  startupUrls: string[];
  notes?: string;
  status: 'idle' | 'launching' | 'running' | 'error';
  lastUsedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface ProfileReorderInput {
  /** 当前工作区全部正常环境按目标顺序排列的 ID，必须无遗漏、无重复。 */
  profileIds: Uuid[];
}

export type ProfileDownloadState = 'in_progress' | 'complete' | 'cancelled' | 'interrupted';

/** 只暴露下载记录元数据；本地绝对路径由主进程按 downloadId 重新读取。 */
export interface ProfileDownloadItem {
  id: string;
  fileName: string;
  state: ProfileDownloadState;
  receivedBytes: number;
  totalBytes?: number;
  startedAt?: IsoDateTime;
  fileExists: boolean;
  /** 旧版本自动化下载遗留在 Playwright 临时目录中。 */
  temporary: boolean;
}

export interface ProxyFailoverPolicy {
  enabled: boolean;
}

/** 主备中继与 Chromium 网络错误监控共享的目标连接坐标，不包含 URL query 或请求体。 */
export interface ProxyTunnelTarget {
  host: string;
  port: number;
  scheme?: 'http' | 'https';
}

export type ProxyResourceRouteSource = 'manual' | 'learned';

/** 已确认只能经备用出口访问的按主机资源规则；不包含 URL 路径、query 或凭据。 */
export interface ProxyResourceRoute {
  profileId: Uuid;
  host: string;
  port: number;
  scheme: 'http' | 'https';
  mode: 'backup-only';
  source: ProxyResourceRouteSource;
  evidenceCount: number;
  lastEvidenceAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface ProxyResourceRouteInput {
  profileId: Uuid;
  host: string;
  port?: number;
  scheme?: 'http' | 'https';
}

export type ProxyRouteKind = 'fixed-resource' | 'temporary-host' | 'temporary-profile';

export type ProxyRouteReason =
  | 'PRIMARY_PROXY_CONNECT_FAILED'
  | 'PRIMARY_PROXY_AUTH_FAILED'
  | 'PRIMARY_PROXY_GLOBAL_OUTAGE'
  | 'PRIMARY_TARGET_CONNECT_FAILED'
  | 'PRIMARY_TARGET_STREAM_FAILED'
  | 'PRIMARY_TARGET_TIMEOUT'
  | 'RESOURCE_REQUIRES_BACKUP'
  | 'BACKUP_PROXY_FAILED';

export interface ProxyRouteState {
  profileId: Uuid;
  scope: 'host' | 'profile';
  host?: string;
  port?: number;
  scheme?: 'http' | 'https';
  active: 'primary' | 'backup' | 'unavailable';
  backupProxyId?: Uuid;
  reason?: ProxyRouteReason;
  changedAt: IsoDateTime;
  /** 固定资源规则与临时故障决策严格分离，批量恢复只清除后者。 */
  kind: ProxyRouteKind;
  /** 仅固定资源规则为 true；临时备用允许冷却结束后重新尝试主链路。 */
  pinnedForSession: boolean;
  retryPrimaryAt?: IsoDateTime;
  resourceRouteSource?: ProxyResourceRouteSource;
  backupExitIp?: string;
  backupExitIpCheckedAt?: IsoDateTime;
}

export interface ProfileProxyStatus {
  profileId: Uuid;
  active: 'primary' | 'partial-backup' | 'backup' | 'unavailable';
  primaryProxyId?: Uuid;
  backupProxyId?: Uuid;
  /** 本次启动后成功建立的新隧道数；不是请求数、字节数或代理可用率。 */
  connectionStats?: {
    primary: number;
    backup: number;
  };
  /** 备用已生效不代表出口探测成功；失败后必须披露后台重试，不能永久伪装成首次确认中。 */
  backupExitStatus?: 'checking' | 'verified' | 'retry-scheduled';
  /** 全局故障后台恢复进度；固定资源分流不会触发该状态。 */
  primaryRecovery?: { consecutiveSuccesses: number; nextProbeAt?: IsoDateTime };
  switchedHostCount: number;
  routes: ProxyRouteState[];
}

export interface ProfileProxyChainStatus {
  profileId: Uuid;
  checkedAt: IsoDateTime;
  route: ProfileProxyStatus;
  primary?: ProxyHealth;
  backup?: ProxyHealth;
  /** 每个前置节点自身的直连探测，顺序与 proxyUpstreamIds 一致。 */
  primaryUpstreams?: ProxyHealth[];
  backupUpstreams?: ProxyHealth[];
  /** 前置节点自身的直连探测；主/备出口结果仍表示包含前置的完整链路。 */
  primaryUpstream?: ProxyHealth;
  backupUpstream?: ProxyHealth;
  /** 仅新连接可手动切回；若要让既有连接也全部重建，则仍需重启。 */
  restartRequired: boolean;
}

export interface IndexedDbDatabaseSnapshot {
  name: string;
  version: number;
  stores: Array<{
    name: string;
    autoIncrement: boolean;
    keyPath?: string;
    keyPathArray?: string[];
    records: Array<{
      key?: unknown;
      keyEncoded?: unknown;
      value?: unknown;
      valueEncoded?: unknown;
    }>;
    indexes: Array<{
      name: string;
      keyPath?: string;
      keyPathArray?: string[];
      multiEntry: boolean;
      unique: boolean;
    }>;
  }>;
}

export type BrowserOpfsEntrySnapshot =
  { path: string; type: 'directory' } | { path: string; type: 'file'; base64: string };

export interface BrowserSessionStorageSnapshot {
  /** 捕获时标签页的最终 URL；同一 origin 的多个标签页分别保存。 */
  url: string;
  origin: string;
  items: Array<{ name: string; value: string }>;
}

/**
 * Chromium 地址栏和历史页使用的 SQLite 数据库快照。
 * 由主进程随环境状态信封加密保存，不能在渲染进程或日志中展开。
 */
export interface BrowserHistorySnapshot {
  database: string;
  journal?: string;
}

export interface BrowserStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }>;
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
    indexedDB?: IndexedDbDatabaseSnapshot[];
    opfs?: BrowserOpfsEntrySnapshot[];
  }>;
  /** v1 旧备份可缺省；按标签页保存，避免同 origin 页面互相覆盖。 */
  sessionStorage?: BrowserSessionStorageSnapshot[];
  /** 上次会话的 HTTP(S) 标签页地址，按窗口顺序保存；随整个状态信封加密。 */
  openTabs?: string[];
  /** 旧环境可缺省；用于重启后恢复历史记录和地址栏自动补全。 */
  history?: BrowserHistorySnapshot;
}

export type ProfileStateVersionReason = 'manual' | 'close' | 'before-restore';

export interface ProfileStateSummary {
  cookieCount: number;
  originCount: number;
  indexedDbCount: number;
  opfsFileCount: number;
  openTabCount: number;
}

export interface ProfileStateVersion extends ProfileStateSummary {
  id: Uuid;
  profileId: Uuid;
  createdAt: IsoDateTime;
  reason: ProfileStateVersionReason;
  /** 密文大小，用于本地保留策略；不暴露任何浏览器正文。 */
  storageBytes: number;
}

export interface ProfileStateVersionList {
  current?: ProfileStateSummary & { updatedAt: IsoDateTime };
  versions: ProfileStateVersion[];
}

export interface ProfileStateRestoreResult {
  restored: boolean;
  version: ProfileStateVersion;
  /** 恢复前自动保存的当前状态，可用于再次追回。 */
  safetyVersion?: ProfileStateVersion;
}

export interface ProfileBackupEnvelope {
  format: 'shadowedge-profile-backup';
  version: 1;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string };
  payload: { ciphertext: string; wrappedKey: string; iv: string };
}

export interface ProfileBackupExportResult {
  saved: boolean;
  path?: string;
  cookieCount: number;
  originCount: number;
  indexedDbCount: number;
  opfsFileCount: number;
}

/** 当前筛选结果的非敏感清单导出；不包含代理地址、凭据、指纹或登录态。 */
export interface ProfileInventoryExportResult {
  saved: boolean;
  path?: string;
  exportedCount: number;
}

export interface ProfileBackupImportResult {
  imported: boolean;
  profile?: BrowserProfile;
  cookieCount: number;
  originCount: number;
  indexedDbCount: number;
  opfsFileCount: number;
}

export interface WorkspaceBackupEnvelope {
  format: 'shadowedge-workspace-backup';
  version: 1;
  createdAt: IsoDateTime;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string };
  payload: { ciphertext: string; wrappedKey: string; iv: string };
}

/** 只用于展示和审计的数量，不包含账号、代理或浏览器秘密。 */
export interface WorkspaceBackupSummary {
  profileCount: number;
  proxyCount: number;
  groupCount: number;
  accountCount: number;
  passkeyCount: number;
  workflowCount: number;
  scheduleCount: number;
  routeCount: number;
  loginStateCount: number;
  cookieCount: number;
}

export interface WorkspaceBackupMetadata {
  createdAt: IsoDateTime;
  includesLoginState: boolean;
  summary: WorkspaceBackupSummary;
}

export interface WorkspaceBackupExportResult {
  saved: boolean;
  path?: string;
  summary: WorkspaceBackupSummary;
}

export interface WorkspaceBackupPreviewResult {
  opened: boolean;
  /** 仅在主进程保存短期解封结果，渲染层不会接触秘密或备份正文。 */
  ticket?: string;
  backup?: WorkspaceBackupMetadata;
  currentProfileCount: number;
}

export interface WorkspaceBackupRestoreResult {
  restored: boolean;
  summary: WorkspaceBackupSummary;
}

/** 允许用户纠偏的地理指纹；种子、UA、硬件与噪声核心始终由主进程锁定。 */
export type FingerprintEnvironmentOverrides = Partial<
  Pick<FingerprintProfile, 'timezone' | 'languages' | 'geolocation'>
>;

export interface ProfileCreateInput {
  name: string;
  appearance?: ProfileAppearance;
  platformTag?: string;
  platformSiteId?: string;
  /** 云端 Profile/店铺/地区绑定；空字符串或 null 视为未配置。 */
  lankunProfileId?: string | null;
  tiktokShopId?: string | null;
  shopRegion?: string | null;
  shopId?: string | null;
  region?: string | null;
  groupId?: Uuid;
  tags?: string[];
  /** 缺省为 DEFAULT_PROFILE_PROXY_ID；DIRECT_PROXY_ID 或空字符串表示直连，持久化时为 undefined。 */
  proxyId?: Uuid;
  /** 显式提交完整前置链；空数组清除全部前置。 */
  proxyUpstreamIds?: Uuid[];
  proxyUpstreamId?: Uuid;
  /** 缺省在直连主线路下使用 DEFAULT_PROFILE_BACKUP_PROXY_ID；空字符串表示明确不配置备用。 */
  backupProxyId?: Uuid;
  backupProxyUpstreamIds?: Uuid[];
  backupProxyUpstreamId?: Uuid;
  proxyFailover?: ProxyFailoverPolicy;
  startupUrls?: string[];
  notes?: string;
  /** 多开设置；缺省为 true。 */
  allowMultiOpen?: boolean;
  /** 供应模式；缺省为 custom，托管模式需同时提供 managedDevice。 */
  provisioningMode?: ProfileProvisioningMode;
  managedDevice?: ManagedDeviceBinding;
  /** 画像平台；'host' 跟随宿主机（推荐），缺省由主进程按 'host' 处理。 */
  platform?: Platform | 'host';
  fingerprintSeed?: string;
  overrides?: Partial<FingerprintProfile>;
}

export interface ProfileGroup {
  id: Uuid;
  /** 本地工作区归属；可选仅用于兼容 U1.4 之前的持久化记录。 */
  workspaceId?: Uuid;
  orgId: Uuid;
  name: string;
  color?: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface ProfileGroupInput {
  id?: Uuid;
  name: string;
  color?: string;
}

/** 批量显式调整平台归属；未提交该字段表示保持原平台与站点策略。 */
export type ProfileBatchPlatformUpdate =
  | { action: 'clear' }
  | { action: 'detachSite' }
  | { action: 'setTag'; platformTag: string }
  | { action: 'setSite'; siteId: string };

/** 渲染层只能修改白名单业务字段与地理纠偏项，核心画像、状态和本地路径由主进程独占。 */
export interface ProfileUpdateInput {
  name?: string;
  appearance?: ProfileAppearance;
  /** null 或空字符串明确清除平台标签；undefined 表示不修改。 */
  platformTag?: string | null;
  /** null 或空字符串清除对应绑定；undefined 表示不修改。 */
  lankunProfileId?: string | null;
  tiktokShopId?: string | null;
  shopRegion?: string | null;
  shopId?: string | null;
  region?: string | null;
  /** null 表示明确移出分组；undefined 表示不修改。 */
  groupId?: Uuid | null;
  tags?: string[];
  favorite?: boolean;
  allowMultiOpen?: boolean;
  /** 支持将托管环境降级为自定义环境，或将自定义环境升级为托管设备。 */
  provisioningMode?: ProfileProvisioningMode;
  /** null 明确解除托管设备绑定；undefined 表示不修改。 */
  managedDevice?: ManagedDeviceBinding | null;
  /** DIRECT_PROXY_ID、空字符串或 undefined（更新字段时）表示直连；undefined 在创建字段中表示使用默认值。 */
  proxyId?: Uuid;
  /** undefined 表示不修改；空数组明确清除全部前置。 */
  proxyUpstreamIds?: Uuid[];
  proxyUpstreamId?: Uuid;
  /** 更新时传空字符串或 undefined 清除备用；不传字段表示保持不变。 */
  backupProxyId?: Uuid;
  backupProxyUpstreamIds?: Uuid[];
  backupProxyUpstreamId?: Uuid;
  proxyFailover?: ProxyFailoverPolicy;
  startupUrls?: string[];
  notes?: string;
  /** 手动地理纠偏；显式值优先于代理自动跟随，undefined 的 geolocation 表示清除坐标。 */
  fingerprintOverrides?: FingerprintEnvironmentOverrides;
}

/**
 * 批量整理开放分组、标签和线路配置；核心画像与存储状态仍须逐项编辑。
 * undefined 表示保持原值，null 表示清除主/备代理或对应前置。
 */
export interface ProfileBatchUpdateInput {
  profileIds: Uuid[];
  groupId?: Uuid | null;
  addTags?: string[];
  removeTags?: string[];
  /** 显式设置平台标签、解除站点关联或绑定当前目录中的站点。 */
  platform?: ProfileBatchPlatformUpdate;
  /** 替换全部启动页；空数组明确清空，并解除原有的一键站点关联。 */
  startupUrls?: string[];
  /** 追加启动页并去重，保留原有一键站点关联；不能与 startupUrls 同时传入。 */
  addStartupUrls?: string[];
  proxyId?: Uuid | null;
  proxyUpstreamIds?: Uuid[] | null;
  proxyUpstreamId?: Uuid | null;
  backupProxyId?: Uuid | null;
  backupProxyUpstreamIds?: Uuid[] | null;
  backupProxyUpstreamId?: Uuid | null;
  /** 仅修改自动切换开关；清除备用代理时会同时清除该策略。 */
  proxyFailover?: ProxyFailoverPolicy;
}

export interface PlatformSitePolicy {
  id: string;
  platformTag: string;
  label: string;
  url: string;
  countryCodes: string[];
  languages: string[];
  timezone: string;
}

export interface PlatformPolicyCatalog {
  version: string;
  policies: PlatformPolicy[];
}

export interface PlatformPolicy {
  tag: string;
  label: string;
  sites: PlatformSitePolicy[];
}

export interface ProfileSiteSwitchResult {
  profile: BrowserProfile;
  opened: boolean;
  failures: Array<{ url: string; error: string }>;
}

export interface LaunchOptions {
  profileId: Uuid;
  headless?: boolean;
  /** 开放 CDP 端口给 RPA / 外部自动化框架。 */
  remoteDebugging?: boolean;
  /** 忽略代理健康检查强制启动，仅用于排障。 */
  ignoreProxyCheck?: boolean;
  /** 启动闸门实测的主代理出口；由主进程覆盖写入，仅用于原生线路展示。 */
  primaryExitIp?: string;
  extraArgs?: string[];
}

export type KernelFallbackPolicy = 'allow-patchright' | 'require-chromium-cdp';

export interface KernelRuntimeConfig {
  /** 用户显式配置的自研内核可执行文件；缺省时使用环境变量或标准安装目录。 */
  executablePath?: string;
  fallbackPolicy: KernelFallbackPolicy;
}

export type KernelPackageFileType = 'file' | 'symlink';

export interface KernelPackageFile {
  path: string;
  type: KernelPackageFileType;
  sha256: string;
  size: number;
}

export interface KernelPackageManifest {
  format: 'shadowedge-kernel-package';
  version: 1;
  kernelVersion: string;
  platform: Platform;
  arch: string;
  executable: string;
  createdAt: IsoDateTime;
  files: KernelPackageFile[];
}

export interface KernelInstallation {
  version: string;
  platform: Platform;
  arch: string;
  installedAt: IsoDateTime;
  active: boolean;
}

export interface KernelDistributionStatus {
  available: boolean;
  trustedKeyConfigured: boolean;
  activeVersion?: string;
  executablePath?: string;
  installations: KernelInstallation[];
}

export interface KernelPackageInstallResult {
  installed: boolean;
  status: KernelDistributionStatus;
}

export interface KernelRuntimeStatus extends KernelRuntimeConfig {
  /** 本次实际解析到的路径，与 configured executablePath 分开避免覆盖用户配置。 */
  resolvedExecutablePath?: string;
  source: 'configured' | 'environment' | 'installed' | 'none';
  available: boolean;
}

export interface LaunchResult {
  profileId: Uuid;
  sessionId: Uuid;
  /** 浏览器主进程 PID；驱动无法查询时省略，禁止用 0 冒充真实进程。 */
  pid?: number;
  wsEndpoint?: string;
  startedAt: IsoDateTime;
  /**
   * 实际承载本次会话的内核驱动名（如 chromium-cdp / patchright-chromium）。
   * 自研内核不可用时回退 Patchright 必须在此显式标记，不允许静默降级。
   */
  kernelUsed?: string;
}

/** 浏览器未经应用主动关闭而退出时的诊断信息；手动关窗与进程崩溃均属于此类。 */
export interface BrowserProcessExit {
  profileId: Uuid;
  pid?: number;
  startedAt: IsoDateTime;
  kernelUsed: string;
  reason: 'unexpected';
}

// ---------------------------------------------------------------------------
// RPA
// ---------------------------------------------------------------------------

export type RpaNodeKind =
  | 'navigate'
  | 'click'
  | 'type'
  | 'wait'
  | 'extract'
  | 'screenshot'
  | 'select'
  | 'check'
  | 'upload'
  | 'download'
  | 'newTab'
  | 'switchTab'
  | 'closeTab'
  | 'condition'
  | 'loop'
  | 'script'
  | 'http';

export interface RpaNode {
  id: string;
  kind: RpaNodeKind;
  params: Record<string, unknown>;
  next?: string;
  /** condition 的假分支；真分支沿用 next。 */
  elseNext?: string;
  onError?: 'stop' | 'continue' | 'retry';
  retries?: number;
}

export interface RpaGraph {
  entry: string;
  nodes: Record<string, RpaNode>;
  /** 默认 10000，防止错误回边耗尽资源。 */
  maxSteps?: number;
  /** 整个环境本次运行的总超时，默认 300000ms。 */
  timeoutMs?: number;
}

export interface RpaWorkflow {
  id: Uuid;
  /** 本地工作区归属；可选仅用于兼容 U1.4 之前的持久化记录。 */
  workspaceId?: Uuid;
  orgId: Uuid;
  name: string;
  version: number;
  graph: RpaGraph;
  inputsSchema?: unknown;
  createdBy: Uuid;
  updatedAt: IsoDateTime;
}

export interface RpaWorkflowInput {
  id?: Uuid;
  name: string;
  graph: RpaGraph;
  inputsSchema?: unknown;
}

export interface RpaRunInput {
  workflowId: Uuid;
  profileIds: Uuid[];
  inputs?: unknown;
}

export interface RpaRecordingState {
  profileId: Uuid;
  startUrl: string;
  startedAt: IsoDateTime;
}

export interface RpaRecordedTarget {
  selector: string;
  /** 旧版单层 Iframe 定位；主框架事件省略。 */
  frameSelector?: string;
  /** 从主文档到目标框架的完整路径；与 frameSelector 互斥。 */
  frameSelectors?: string[];
  /** 首选 selector 失效后的有序候选，不包含首选本身，最多 5 个。 */
  selectors?: string[];
}

export type RpaRecordedAction =
  | { kind: 'navigate'; url: string }
  | ({ kind: 'click' } & RpaRecordedTarget)
  | ({ kind: 'type'; text: string } & RpaRecordedTarget)
  | ({ kind: 'select'; value: string } & RpaRecordedTarget)
  | ({ kind: 'select'; values: string[] } & RpaRecordedTarget)
  | ({ kind: 'check'; checked: boolean } & RpaRecordedTarget)
  | { kind: 'newTab' }
  | { kind: 'switchTab'; index: number }
  | { kind: 'closeTab'; index: number };

export interface RpaRecordingResult {
  graph: RpaGraph;
  /** 只报告数量，密码值不会离开页面脚本。 */
  ignoredPasswordFields: number;
  droppedActions: number;
}

export interface RpaSchedule {
  workflowId: Uuid;
  profileIds: Uuid[];
  /** 1..10080 分钟；到期串行执行，关机期间不追赶历史次数。 */
  intervalMinutes: number;
  enabled: boolean;
  nextRunAt: IsoDateTime;
  lastRunAt?: IsoDateTime;
  lastError?: string;
  updatedAt: IsoDateTime;
}

export interface RpaScheduleInput {
  workflowId: Uuid;
  profileIds: Uuid[];
  intervalMinutes: number;
  enabled: boolean;
  /** 仅在主进程解密使用；SQLite 中通过信封加密保存，列表接口不回传。 */
  inputs?: Record<string, unknown>;
}

export type RpaRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface RpaRun {
  id: Uuid;
  workflowId: Uuid;
  profileId: Uuid;
  status: RpaRunStatus;
  startedAt?: IsoDateTime;
  finishedAt?: IsoDateTime;
  error?: string;
  /** 最终失败节点的安全诊断；不包含工作流输入值。 */
  failure?: {
    nodeId: string;
    nodeKind: RpaNodeKind;
    errorCode: ErrorCode;
    attempt: number;
    pageUrl?: string;
    screenshotUri?: string;
  };
  /** extract 节点按 key 产生的文本结果。 */
  outputs?: Record<string, string | null>;
  artifacts: Array<{ kind: 'screenshot' | 'log' | 'json' | 'video' | 'download'; uri: string }>;
}

// ---------------------------------------------------------------------------
// 账号凭据（密码明文永远不进入跨进程返回契约）
// ---------------------------------------------------------------------------

export interface AccountTotpSettings {
  /** 仅允许匹配当前 Origin 页面内的验证码输入框。 */
  selector: string;
  digits: 6 | 8;
  period: 30;
}

export type AccountKind = 'ecommerce' | 'payment' | 'email' | 'extension' | 'custom';

export interface AccountCredential {
  id: Uuid;
  profileId: Uuid;
  label: string;
  kind: AccountKind;
  tags: string[];
  /** 仅记录填充动作完成时间，不推断业务平台已经登录成功。 */
  lastAutofillAt?: IsoDateTime;
  /** 精确协议 + 主机 + 端口，不允许路径、query 或 hash。 */
  origin: string;
  username: string;
  usernameSelector: string;
  passwordSelector: string;
  submitSelector?: string;
  /** 只暴露配置状态与目标选择器，密钥和实时验证码不进入渲染契约。 */
  totp?: AccountTotpSettings;
  deletedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export type AccountCredentialInput = Omit<AccountCredential, 'id' | 'createdAt' | 'updatedAt' | 'kind' | 'tags'> & {
  id?: Uuid;
  /** 旧客户端未提供时使用 custom；标签仅用于本机整理。 */
  kind?: AccountKind;
  tags?: string[];
  /** 新建必填；更新省略时保留原密文。 */
  password?: string;
  /** 配置或替换 TOTP 时提供；省略时保留原密钥。 */
  totpSecret?: string;
  /** 只有显式禁用才清除已保存的二步验证配置与密文。 */
  disableTotp?: boolean;
};

export interface AccountWorkspaceList {
  accounts: AccountCredential[];
  deleted: AccountCredential[];
}

export interface AccountAutofillResult {
  credentialId: Uuid;
  profileId: Uuid;
  origin: string;
  submitted: boolean;
  secondFactorFilled: boolean;
  usernameFilled?: boolean;
  passwordFilled?: boolean;
}

/** Passkey 列表只暴露管理元数据；私钥和完整凭据不会进入 IPC。 */
export interface PasskeyCredentialInfo {
  id: Uuid;
  accountId: Uuid;
  profileId: Uuid;
  rpId: string;
  userName?: string;
  userDisplayName?: string;
  signCount: number;
  lastUsedAt?: IsoDateTime;
  createdAt: IsoDateTime;
}

/** 主进程内部用于 CDP 恢复与信封加密的完整 WebAuthn 凭据。 */
export interface PasskeyCredentialMaterial {
  credentialId: string;
  isResidentCredential: boolean;
  rpId: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
  largeBlob?: string;
  backupEligibility?: boolean;
  backupState?: boolean;
  userName?: string;
  userDisplayName?: string;
}

// ---------------------------------------------------------------------------
// 审计
// ---------------------------------------------------------------------------

export const LOCAL_AUDIT_TARGET_TYPES = [
  'profile',
  'profile-group',
  'proxy',
  'account',
  'session',
  'rpa',
  'sync',
  'kernel',
  'workspace',
] as const;
export type LocalAuditTargetType = (typeof LOCAL_AUDIT_TARGET_TYPES)[number];

export interface LocalAuditEvent {
  seq: number;
  at: IsoDateTime;
  actor: string;
  action: string;
  targetType: LocalAuditTargetType;
  targetId?: string;
  /** 主进程写入和读取时已递归脱敏，不包含凭据或 URL query/hash。 */
  detail?: Record<string, unknown>;
}

export interface LocalAuditQuery {
  targetType?: LocalAuditTargetType;
  targetId?: string;
  action?: string;
  /** 发生时间下限（含），ISO 时间。 */
  fromAt?: IsoDateTime;
  /** 发生时间上限（不含），ISO 时间。 */
  toAt?: IsoDateTime;
  /** 稳定游标：仅返回 seq 小于该值的更早记录。 */
  beforeSeq?: number;
  limit?: number;
}

export interface AuditEvent {
  id: Uuid;
  orgId: Uuid;
  actorId: Uuid;
  action: string;
  target: { kind: string; id: string };
  metadata?: Record<string, unknown>;
  ip?: string;
  /** 前序事件哈希，形成防篡改链。 */
  prevHash?: string;
  hash: string;
  createdAt: IsoDateTime;
}

export interface ProfileGovernance {
  profileId: Uuid;
  accountProtection: boolean;
  maxConcurrentUsers: number;
  updatedAt?: IsoDateTime;
}

export interface ProfileGovernanceInput {
  profileId: Uuid;
  accountProtection: boolean;
  maxConcurrentUsers: number;
}

export interface AdditionalAccount {
  id: Uuid;
  profileId: Uuid;
  label: string;
  platform: string;
  loginUrl: string;
  username: string;
  hasSecret: boolean;
  hasTotp: boolean;
  accountProtection: boolean;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface AdditionalAccountInput {
  id?: Uuid;
  profileId: Uuid;
  label: string;
  platform?: string;
  loginUrl?: string;
  username?: string;
  password?: string;
  totpSecret?: string;
  accountProtection?: boolean;
}

export interface BoundProfileBrief {
  profileId: Uuid;
  name: string;
  platformTag: string;
  platformSiteId: string;
}

export interface ProxyBindingRisk {
  proxyId: Uuid;
  existingCount: number;
  existingProfiles: BoundProfileBrief[];
  riskLevel: 'none' | 'multi_site_notice' | 'high_association_risk';
  warningMessage?: string;
}

export interface BindProfilesToProxyInput {
  proxyId: Uuid;
  profileIds: Uuid[];
  acknowledgeRisk?: boolean;
}

export interface BindProfilesToProxyResult {
  ok: boolean;
  risk: ProxyBindingRisk;
}

export interface ProfileGrant {
  id: Uuid;
  profileId: Uuid;
  userId: Uuid;
  includeAdditionalAccounts: boolean;
  canLaunch: boolean;
  canEdit: boolean;
  grantedBy: Uuid;
  updatedAt: IsoDateTime;
}

export interface GrantMembersToProfileInput {
  profileId: Uuid;
  userIds: Uuid[];
  includeAdditionalAccounts: boolean;
}

export interface GrantProfilesToMemberInput {
  userId: Uuid;
  profileIds: Uuid[];
  includeAdditionalAccounts: boolean;
}

export interface BatchImportRow {
  rowNumber?: number;
  platform: string;
  site?: string;
  storeName: string;
  loginAccount?: string;
  loginPassword?: string;
  totpSecret?: string;
  accountProtection: boolean;
  proxyId?: string;
  authorizedUserIds?: string[];
  maxConcurrentUsers?: number;
}

export interface BatchRowValidation {
  rowNumber: number;
  storeName: string;
  valid: boolean;
  errors?: string[];
  warnings?: string[];
}

export interface BatchValidationReport {
  totalRows: number;
  validRows: number;
  invalidRows: number;
  quotaExceeded: boolean;
  quotaMessage?: string;
  rows: BatchRowValidation[];
}

export interface BatchImportCommitResult {
  created: number;
  report: BatchValidationReport;
}

export interface LoginHoursWindow {
  enabled: boolean;
  startTime: string;
  endTime: string;
  timezone: string;
  weekdays: number[];
}

export interface DomBlockRule {
  id: string;
  name: string;
  hostGlob: string;
  selector: string;
  action: 'hide' | 'disable';
}

export interface TeamSecurityPolicy {
  disableDevTools: boolean;
  urlBlocklist: string[];
  urlAllowlist: string[];
  domBlockRules: DomBlockRule[];
  allowedLoginHours: LoginHoursWindow;
  requireDeviceApproval: boolean;
  updatedAt?: IsoDateTime;
}

export interface DeviceApprovalItem {
  id: Uuid;
  userId: Uuid;
  deviceId: Uuid;
  deviceName: string;
  platform: string;
  status: 'pending' | 'approved' | 'rejected';
  decidedBy?: Uuid;
  decidedAt?: IsoDateTime;
  createdAt: IsoDateTime;
}

export interface MemberHandoverResult {
  fromUserId: Uuid;
  toUserId: Uuid;
  transferredGrants: number;
  revokedActiveLeases: number;
}

export interface TeamBookmark {
  id: Uuid;
  title: string;
  url: string;
  folder: string;
  sortOrder: number;
  updatedAt?: IsoDateTime;
}

export interface TeamExtension {
  id: Uuid;
  name: string;
  extensionId: string;
  version: string;
  sourceUrl: string;
  enabled: boolean;
  updatedAt?: IsoDateTime;
}

export interface ProfileLockState {
  profileId: Uuid;
  locked: boolean;
  reason: string;
  lockedBy?: Uuid;
  updatedAt?: IsoDateTime;
}

export interface ProfileTempGrant {
  id: Uuid;
  profileId: Uuid;
  userId: Uuid;
  reason: string;
  expiresAt: IsoDateTime;
  revokedAt?: IsoDateTime;
  grantedBy: Uuid;
  createdAt: IsoDateTime;
}

export interface ProxyHistoryRecord {
  id: Uuid;
  profileId: Uuid;
  proxyId: Uuid;
  proxyLabel: string;
  exitIp: string;
  boundBy: Uuid;
  boundAt: IsoDateTime;
}

export interface DeviceMarketSKU {
  skuCode: string;
  name: string;
  tier: string;
  region: string;
  monthlyPriceCents: number;
  recommendedFor: string[];
  description: string;
}

export interface DeviceMarketOrder {
  id: Uuid;
  skuCode: string;
  tier: string;
  region: string;
  months: number;
  quantity: number;
  amountCents: number;
  status: string;
  autoRenew: boolean;
  proxyIds: Uuid[];
  expiresAt: IsoDateTime;
  createdAt: IsoDateTime;
}

export interface DiagnosticsBundleResult {
  generatedAt: IsoDateTime;
  platform: string;
  arch: string;
  appVersion: string;
  kernelAvailable: boolean;
  profileCount: number;
  proxyCount: number;
  recentAuditCount: number;
  /** 已递归脱敏的 JSON 诊断文本，不包含密码、Cookie、Token 或代理凭据。 */
  jsonContent: string;
}

export interface ProfileCookieImportInput {
  profileId: Uuid;
  cookiesJson: string;
  /** merge 追加合并（默认），replace 整体替换当前 Cookie。 */
  mode?: 'merge' | 'replace';
}

export interface ProfileCookieImportResult {
  importedCount: number;
  skippedCount: number;
  totalCookies: number;
}

export interface ProfileCookieExportResult {
  profileId: Uuid;
  cookieCount: number;
  cookiesJson: string;
}

export interface ProfileClearCookiesResult {
  profileId: Uuid;
  clearedCookies: number;
}

export type ProfileSiteDataType = 'cookies' | 'storage' | 'serviceWorkers' | 'cache';

export interface ProfileClearSiteDataInput {
  profileId: Uuid;
  /** 按域名（含子域）清理 Cookie，例如 ['tiktokshopglobalselling.com']。 */
  cookieDomains?: string[];
  /** 按 origin 清理 localStorage / sessionStorage / ServiceWorker / IndexedDB 等站点数据。 */
  origins?: string[];
  /** 默认 ['cookies', 'storage', 'serviceWorkers']。 */
  types?: ProfileSiteDataType[];
}

export interface ProfileClearSiteDataResult {
  profileId: Uuid;
  clearedCookies: number;
  clearedOrigins: string[];
}

export interface ProfileOpenUrlInput {
  profileId: Uuid;
  url: string;
  /** 是否把窗口/标签页置顶聚焦，默认 true。 */
  focus?: boolean;
  /** 若已有同 origin 标签页是否优先复用，默认 false（新开或复用首个空白页）。 */
  reuseOrigin?: boolean;
}

export interface ProfileOpenUrlResult {
  profileId: Uuid;
  url: string;
  reusedTab: boolean;
}

export type ProfileClearCacheScope = 'all' | 'http' | 'site-data';

export interface ProfileClearCacheInput {
  profileId: Uuid;
  scope: ProfileClearCacheScope;
}

export interface ProfileClearCacheResult {
  profileId: Uuid;
  scope: ProfileClearCacheScope;
  clearedEntries: number;
}

export interface ProfileCloneInput {
  profileId: Uuid;
  /** 克隆数量（1–20），缺省为 1。 */
  count?: number;
  /** 单份克隆时的自定义名称，缺省为「原名称-副本」。 */
  name?: string;
}

export interface ProfileCloneResult {
  profiles: BrowserProfile[];
}

export interface ProfileTransferInput {
  profileId: Uuid;
  toUserId: Uuid;
}

export interface DiagnosticsUploadInput {
  userNote?: string;
}

export interface DiagnosticsUploadResult {
  ticketCode: string;
  expiresAt: IsoDateTime;
  sizeBytes: number;
}
