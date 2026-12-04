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

/** 正文始终以信封密文存储；账号模式的密钥由服务端托管，recovery 模式才由用户独立持有。 */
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

export type SyncKeyStatus = 'ready' | 'recovery-required' | 'not-initialized';
export type SyncConnectionStatus = 'local-only' | 'offline' | 'ready' | 'conflict' | 'error';
export type SyncKeyMode = 'account' | 'recovery';

/** 账号模式由服务端保管工作区密钥；recovery 仅兼容旧版端到端加密工作区。 */
export interface SyncDeviceState {
  keyStatus: SyncKeyStatus;
  keyMode: SyncKeyMode;
  latestChangeSeq: number;
  wrappedWorkspaceKey?: string;
  recoveryWrappedKey?: string;
  recoveryKeyHint?: string;
}

export interface PersonalSyncStatus {
  localWorkspaceId: Uuid;
  connection: SyncConnectionStatus;
  binding?: ConfigurationBinding;
  bindingView?: LocalConfigurationBindingView;
  keyStatus: SyncKeyStatus;
  keyMode?: SyncKeyMode;
  latestChangeSeq: number;
  pendingResources: number;
  conflictCount: number;
  recoveryKeyAvailable: boolean;
  lastSyncedAt?: IsoDateTime;
  lastError?: string;
}

export interface SyncNowResult {
  connection: SyncConnectionStatus;
  pushed: number;
  pulled: number;
  conflicts: number;
  latestChangeSeq: number;
  syncedAt: IsoDateTime;
}

export type SyncConflictChoice = 'local' | 'remote';

export interface SyncConflictVersion {
  deleted: boolean;
  /** 密钥不可用时仍可处理本地版本，但不能查看或应用云端正文。 */
  readable: boolean;
  name: string;
  detail?: string;
  updatedAt?: IsoDateTime;
}

export interface SyncConflictItem {
  resourceType: SyncResourceType;
  resourceId: Uuid;
  detectedAt: IsoDateTime;
  local: SyncConflictVersion;
  remote: SyncConflictVersion;
}

export interface SyncResolveConflictInput {
  resourceType: SyncResourceType;
  resourceId: Uuid;
  choice: SyncConflictChoice;
}

export interface SyncResolveConflictResult {
  remainingConflicts: number;
  pendingResources: number;
}

export interface SyncRecoveryKeyResult {
  recoveryKey: string;
  /** 恢复密钥只用于包裹 WorkspaceKey，不是登录密码。 */
  warning: string;
}

export interface SyncRestoreInput {
  recoveryKey?: string;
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
