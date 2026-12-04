import type { ConfigurationBinding, LocalConfigurationBindingView } from './identity.js';
import type {
  AccountCredential, BrowserProfile, IsoDateTime, PasskeyCredentialInfo, PasskeyCredentialMaterial, ProfileGroup, ProxyCredential,
  ProxyResourceRoute, RpaSchedule, RpaWorkflow, Uuid,
} from './types.js';

export const SYNC_RESOURCE_TYPES = [
  'profile', 'proxy', 'profile-group', 'account-credential',
  'rpa-workflow', 'rpa-schedule', 'proxy-resource-route',
] as const;

export type SyncResourceType = typeof SYNC_RESOURCE_TYPES[number];

export interface SyncCipherEnvelope {
  ciphertext: string;
  wrappedKey: string;
  iv: string;
  payloadHash: string;
  keyVersion: number;
  schemaVersion: number;
}

/** 正文始终以信封密文存储；工作区密钥由服务端托管并按设备公钥分发。 */
export interface SyncObject {
  workspaceId: Uuid;
  resourceType: SyncResourceType;
  resourceId: Uuid;
  revision: number;
  changeSeq?: number;
  deleted: boolean;
  envelope: SyncCipherEnvelope;
}

export interface SyncObjectInput extends SyncObject {
  /** 服务端用于比较期望基线，不能与云端 latestChangeSeq 脱节。 */
  baseChangeSeq: number;
}

export type SyncKeyStatus = 'ready' | 'not-initialized';
export type SyncConnectionStatus = 'local-only' | 'offline' | 'ready' | 'conflict' | 'error';
export type SyncErrorKind = 'network' | 'action';

/** 服务器完成账号认证后，把工作区密钥包裹给当前设备。 */
export interface SyncDeviceState {
  keyStatus: SyncKeyStatus;
  latestChangeSeq: number;
  wrappedWorkspaceKey?: string;
}

export interface PersonalSyncStatus {
  localWorkspaceId: Uuid;
  connection: SyncConnectionStatus;
  binding?: ConfigurationBinding;
  bindingView?: LocalConfigurationBindingView;
  keyStatus: SyncKeyStatus;
  latestChangeSeq: number;
  pendingResources: number;
  /** 旧版人工冲突数量；云端优先策略下成功同步后为 0。 */
  conflictCount: number;
  lastSyncedAt?: IsoDateTime;
  lastError?: string;
  lastErrorKind?: SyncErrorKind;
}

export interface SyncNowResult {
  connection: SyncConnectionStatus;
  pushed: number;
  pulled: number;
  /** 保留用于兼容既有 IPC 结果；当前策略不再新增人工冲突。 */
  conflicts: number;
  latestChangeSeq: number;
  syncedAt: IsoDateTime;
}

export interface SyncRestoreInput {
  /** 本地与云端均有不同配置时必须显式确认；云端为空时服务端也拒绝调用。 */
  replaceLocal: boolean;
}

export interface SyncRestoreResult {
  restored: number;
  latestChangeSeq: number;
  restoredAt: IsoDateTime;
}


/** 第一层 WorkspaceKey 密文内部的资源正文；敏感字段只在主进程内存短暂出现。 */
export type ConfigurationResourcePayload =
  | { resourceType: 'profile'; resourceId: Uuid; value: BrowserProfile }
  | { resourceType: 'proxy'; resourceId: Uuid; value: { credential: ProxyCredential; password?: string } }
  | { resourceType: 'profile-group'; resourceId: Uuid; value: ProfileGroup }
  | { resourceType: 'account-credential'; resourceId: Uuid; value: { credential: AccountCredential; password: string; totpSecret?: string } }
  | { resourceType: 'rpa-workflow'; resourceId: Uuid; value: RpaWorkflow }
  | { resourceType: 'rpa-schedule'; resourceId: Uuid; value: { schedule: RpaSchedule; inputs?: Record<string, unknown> } }
  | { resourceType: 'proxy-resource-route'; resourceId: Uuid; value: ProxyResourceRoute };

/** 本地加密备份额外包含 Passkey；个人云同步仍只使用上面的资源类型。 */
export type WorkspaceBackupResourcePayload = ConfigurationResourcePayload |
  { resourceType: 'passkey-credential'; resourceId: Uuid; value: {
    credential: PasskeyCredentialInfo;
    material: PasskeyCredentialMaterial;
  } };
