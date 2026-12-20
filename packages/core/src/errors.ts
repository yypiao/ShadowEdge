/** 统一错误模型：所有跨层错误必须携带稳定 code，便于 UI 与 SDK 精确处理。 */

export type ErrorCode =
  | 'E_AUTH_REQUIRED'
  | 'E_AUTH_INVALID_INPUT'
  | 'E_INVALID_CREDENTIALS'
  | 'E_EMAIL_NOT_VERIFIED'
  | 'E_VERIFICATION_CODE_INVALID'
  | 'E_VERIFICATION_CODE_EXPIRED'
  | 'E_AUTH_SESSION_EXPIRED'
  | 'E_AUTH_SERVICE_UNAVAILABLE'
  | 'E_AUTH_RATE_LIMITED'
  | 'E_CONFIGURATION_ALREADY_BOUND'
  | 'E_CONFIGURATION_BOUND_TO_OTHER_USER'
  | 'E_CONFIGURATION_BIND_CONFLICT'
  | 'E_CONFIGURATION_BIND_PRECONDITION_FAILED'
  | 'E_CONFIGURATION_BIND_NOT_FOUND'
  | 'E_ACCOUNT_NOT_FOUND'
  | 'E_ACCOUNT_NOT_DELETED'
  | 'E_ACCOUNT_PASSWORD_REQUIRED'
  | 'E_ACCOUNT_TOTP_SECRET_REQUIRED'
  | 'E_ACCOUNT_TOTP_INVALID'
  | 'E_ACCOUNT_ORIGIN_MISMATCH'
  | 'E_ACCOUNT_SELECTOR_UNSAFE'
  | 'E_PASSKEY_NOT_FOUND'
  | 'E_PASSKEY_UNAVAILABLE'
  | 'E_PASSKEY_TIMEOUT'
  | 'E_PASSKEY_CANCELLED'
  | 'E_PASSKEY_ORIGIN_MISMATCH'
  | 'E_PERMISSION_DENIED'
  | 'E_ORG_NOT_FOUND'
  | 'E_ORG_MEMBERSHIP_REQUIRED'
  | 'E_ORG_MEMBER_SUSPENDED'
  | 'E_ORG_LAST_OWNER'
  | 'E_ORG_MEMBER_EXISTS'
  | 'E_ORG_MEMBER_NOT_FOUND'
  | 'E_ORG_INVITATION_EXISTS'
  | 'E_ORG_INVITATION_INVALID_STATE'
  | 'E_ORG_CONCURRENT_UPDATE'
  | 'E_ORG_PROFILE_SCOPE_INVALID'
  | 'E_ORG_INVITATION_NOT_FOUND'
  | 'E_ORG_INVITATION_EXPIRED'
  | 'E_DEVICE_NOT_FOUND'
  | 'E_DEVICE_REVOKED'
  | 'E_DEVICE_APPROVAL_REQUIRED'
  | 'E_LANKUN_AGENT_DISABLED'
  | 'E_LANKUN_AGENT_NOT_PAIRED'
  | 'E_LANKUN_AGENT_API_UNAVAILABLE'
  | 'E_LANKUN_AGENT_API_REJECTED'
  | 'E_LANKUN_AGENT_UNAUTHORIZED'
  | 'E_LANKUN_AGENT_STATE_INVALID'
  | 'E_GRANT_NOT_FOUND'
  | 'E_GRANT_INVALID'
  | 'E_LEASE_NOT_FOUND'
  | 'E_LEASE_CONFLICT'
  | 'E_LEASE_EXPIRED'
  | 'E_LEASE_FENCING_TOKEN_STALE'
  | 'E_APPROVAL_NOT_FOUND'
  | 'E_APPROVAL_REQUIRED'
  | 'E_APPROVAL_EXPIRED'
  | 'E_APPROVAL_INVALID_STATE'
  | 'E_API_CREDENTIAL_NOT_FOUND'
  | 'E_API_CREDENTIAL_REVOKED'
  | 'E_API_CREDENTIAL_EXPIRED'
  | 'E_API_SCOPE_DENIED'
  | 'E_PROFILE_NOT_FOUND'
  | 'E_PROFILE_BUSY'
  | 'E_PROFILE_LOCKED'
  | 'E_PROFILE_NOT_RUNNING'
  | 'E_PROFILE_INVALID'
  | 'E_DOWNLOAD_HISTORY_UNAVAILABLE'
  | 'E_DOWNLOAD_NOT_FOUND'
  | 'E_DOWNLOAD_FILE_MISSING'
  | 'E_DOWNLOAD_OPEN_FAILED'
  | 'E_PROFILE_GROUP_NOT_FOUND'
  | 'E_STORAGE_STATE_FAILED'
  | 'E_STORAGE_STATE_NOT_FOUND'
  | 'E_SYNC_STATE_INVALID'
  | 'E_SYNC_STATE_CONFLICT'
  | 'E_SYNC_STATE_NOT_FOUND'
  | 'E_KEYRING_UNAVAILABLE'
  | 'E_FINGERPRINT_INCONSISTENT'
  | 'E_FINGERPRINT_VERSION_UNSUPPORTED'
  | 'E_CATALOG_SNAPSHOT_MISSING'
  | 'E_FINGERPRINT_CATALOG_NOT_FOUND'
  | 'E_PROXY_NOT_FOUND'
  | 'E_PROXY_INVALID'
  | 'E_PROXY_IN_USE'
  | 'E_PROXY_UNREACHABLE'
  | 'E_PROXY_PROVIDER_UNAVAILABLE'
  | 'E_PROXY_GEO_MISMATCH'
  | 'E_KERNEL_LAUNCH_FAILED'
  | 'E_KERNEL_CAPABILITY_UNSUPPORTED'
  | 'E_KERNEL_NETWORK_ROUTING_FAILED'
  | 'E_KERNEL_NETWORK_DIRECT_FORBIDDEN'
  | 'E_KERNEL_NOT_INSTALLED'
  | 'E_KERNEL_PACKAGE_INVALID'
  | 'E_KERNEL_SIGNATURE_INVALID'
  | 'E_KERNEL_VERSION_NOT_FOUND'
  | 'E_KERNEL_VERSION_NOT_PINNED'
  | 'E_KERNEL_UPGRADE_NOT_CONFIRMED'
  | 'E_KERNEL_UPDATE_UNAVAILABLE'
  | 'E_KERNEL_UPDATE_INCOMPATIBLE'
  | 'E_KERNEL_UPDATE_DOWNLOAD_FAILED'
  | 'E_KERNEL_UPDATE_HASH_MISMATCH'
  | 'E_KERNEL_UPDATE_CANCELLED'
  | 'E_KERNEL_UPDATE_DISK_SPACE'
  | 'E_KERNEL_RELEASE_REVOKED'
  | 'E_SYNC_CONFLICT'
  | 'E_SYNC_UNAVAILABLE'
  | 'E_SYNC_KEY_REQUIRED'
  | 'E_SYNC_NOT_FOUND'
  | 'E_INVALID_INPUT'
  | 'E_RPA_INVALID_GRAPH'
  | 'E_RPA_INVALID_INPUT'
  | 'E_RPA_RUN_NOT_FOUND'
  | 'E_RPA_WORKFLOW_NOT_FOUND'
  | 'E_RPA_RECORDING_ACTIVE'
  | 'E_RPA_RECORDING_NOT_FOUND'
  | 'E_RPA_NODE_FAILED'
  | 'E_RPA_CANCELLED'
  | 'E_RPA_TIMEOUT'
  | 'E_RPA_STEP_LIMIT'
  | 'E_CRYPTO_UNSEAL_FAILED'
  | 'E_BACKUP_INVALID'
  | 'E_RPA_STEP_FAILED'
  | 'E_QUOTA_EXCEEDED'
  | 'E_INTERNAL';

export class ShadowEdgeError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  /** 是否可由调用方安全重试。 */
  readonly retryable: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ShadowEdgeError';
    this.code = code;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      retryable: this.retryable,
    };
  }
}

export const isShadowEdgeError = (value: unknown): value is ShadowEdgeError =>
  value instanceof ShadowEdgeError;

/** Electron IPC 可结构化克隆的错误载荷；批量 Result 不直接跨进程传 Error 实例。 */
export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
  retryable: boolean;
}

export function toErrorPayload(error: unknown): ErrorPayload {
  if (isShadowEdgeError(error)) return error.toJSON();
  return {
    code: 'E_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}
