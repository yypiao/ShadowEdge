import type {
  BrowserStorageState,
  IsoDateTime,
  ProfileStateSummary,
  ProfileStateVersion,
  ProfileStateVersionReason,
  Uuid,
} from './types.js';
import type { SyncCipherEnvelope } from './personal-sync.js';

export const PROFILE_STATE_SYNC_SCHEMA_VERSION = 1 as const;
export const PROFILE_STATE_SYNC_KEY_VERSION = 1 as const;

/** 创建检查点所需的非正文元数据；generation 在每个环境内严格递增。 */
export interface ProfileStateSyncInput {
  workspaceId: Uuid;
  profileId: Uuid;
  deviceId: Uuid;
  stateGeneration: number;
  capturedAt: IsoDateTime;
  reason: ProfileStateVersionReason;
}

/** 云端可以展示和检索的非敏感信息；正文、密钥和完整 URL 均不放在这里。 */
export interface ProfileStateSyncDescriptor extends ProfileStateSyncInput {
  schemaVersion: typeof PROFILE_STATE_SYNC_SCHEMA_VERSION;
  summary: ProfileStateSummary;
  /** 序列化正文的字节数，用于半包与异常放大检查，不是密文配额。 */
  plaintextBytes: number;
}

/**
 * 登录态检查点独立于普通配置 SyncObject：revision 不复用，冲突保留整个代际。
 * 首版一个对象保存一个检查点，大对象分块协议在此契约稳定后单独扩展。
 */
export interface ProfileStateSyncObject {
  descriptor: ProfileStateSyncDescriptor;
  envelope: SyncCipherEnvelope;
}

export interface ProfileStateSyncPayload {
  descriptor: ProfileStateSyncDescriptor;
  state: BrowserStorageState;
}

export interface ProfileStateSyncPutResult {
  /** false 表示同一设备、同一代际、同一密文的重复上传，并非新写入。 */
  created: boolean;
}

export interface ProfileStateSyncUploadResult extends ProfileStateSyncPutResult {
  /** 仅返回非敏感描述符；密文和解密后的状态留在主进程。 */
  descriptor: ProfileStateSyncDescriptor;
}

export interface ProfileStateSyncListResult {
  objects: ProfileStateSyncObject[];
  /** 键集分页游标；不包含正文、URL 或任何秘密。 */
  nextCursor?: string;
}

export interface ProfileStateCloudRestoreResult {
  restored: boolean;
  descriptor: ProfileStateSyncDescriptor;
  /** 与本地恢复一致，覆盖前先保留当前状态。 */
  safetyVersion?: ProfileStateVersion;
}
