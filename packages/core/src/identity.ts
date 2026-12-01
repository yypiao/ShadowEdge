import type { IsoDateTime, Platform, Uuid } from './types.js';

// ---------------------------------------------------------------------------
// 用户身份与个人工作区
// ---------------------------------------------------------------------------

export interface User {
  id: Uuid;
  /** 服务端已去除首尾空格并统一小写的登录邮箱。 */
  email: string;
  displayName: string;
  status: 'active' | 'disabled';
  emailVerifiedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface PersonalWorkspace {
  id: Uuid;
  ownerUserId: Uuid;
  createdAt: IsoDateTime;
}

export interface DeviceInfo {
  id: Uuid;
  name: string;
  platform: Platform;
  lastSeenAt: IsoDateTime;
  createdAt: IsoDateTime;
}

/** 可跨 IPC 的会话摘要；访问令牌和刷新令牌只允许留在主进程。 */
export interface AuthSessionInfo {
  user: User;
  workspace: PersonalWorkspace;
  deviceId: Uuid;
  accessExpiresAt: IsoDateTime;
}

export interface AuthServerConfig {
  /** 账号与同步服务的 HTTP(S) 根地址，不包含路径或凭据。 */
  url: string;
  source: 'default' | 'environment' | 'custom';
}

export interface AuthServerHealth {
  url: string;
  status: 'ok';
}

export interface AuthRegisterInput {
  email: string;
  displayName: string;
  password: string;
}

/** 重复注册也返回相同结构，避免通过响应判断邮箱是否已存在。 */
export interface AuthRegisterResult {
  email: string;
  verificationRequired: boolean;
}

export interface AuthVerifyEmailInput {
  email: string;
  code: string;
}

export interface AuthVerifyEmailResult {
  email: string;
  verifiedAt: IsoDateTime;
}

export interface AuthResendVerificationInput {
  email: string;
}

export interface AuthLoginInput {
  email: string;
  password: string;
}

export interface AuthForgotPasswordInput {
  email: string;
}

/** 找回与重发邮件使用相同响应，不向调用方泄露账号存在性。 */
export interface AuthMailRequestResult {
  accepted: true;
}

export interface AuthResetPasswordInput {
  token: string;
  newPassword: string;
}

export interface AuthResetPasswordResult {
  resetAt: IsoDateTime;
}

// ---------------------------------------------------------------------------
// 本地工作区配置绑定
// ---------------------------------------------------------------------------

export interface ConfigurationResourceCounts {
  profiles: number;
  proxies: number;
  profileGroups: number;
  rpaWorkflows: number;
}

export type ConfigurationBindingStatus = 'pending' | 'bound' | 'failed';
export type LocalConfigurationBindingStatus = 'unbound' | ConfigurationBindingStatus;

/**
 * 绑定记录只保存资源清单元数据；名称、路径、URL、指纹等正文保存在同步密文中。
 * localWorkspaceId 与 idempotencyKey 共同支持崩溃后的安全重试。
 */
export interface ConfigurationBinding {
  id: Uuid;
  userId: Uuid;
  workspaceId: Uuid;
  localWorkspaceId: Uuid;
  deviceId: Uuid;
  idempotencyKey: string;
  configSchemaVersion: number;
  manifestHash: string;
  resourceCounts: ConfigurationResourceCounts;
  status: ConfigurationBindingStatus;
  createdAt: IsoDateTime;
  confirmedAt?: IsoDateTime;
  unboundAt?: IsoDateTime;
}

export interface ConfigurationBindingCreateInput {
  localWorkspaceId: Uuid;
  deviceId: Uuid;
  idempotencyKey: string;
  configSchemaVersion: number;
  manifestHash: string;
  resourceCounts: ConfigurationResourceCounts;
}

export interface ConfigurationBindingConfirmInput {
  bindingId: Uuid;
  /** confirm 必须匹配创建时的清单，防止绑定过程中本地配置被替换。 */
  manifestHash: string;
}

export interface ConfigurationBindingUnbindInput {
  bindingId: Uuid;
}

export interface ConfigurationBindingRetryInput {
  bindingId: Uuid;
}

export type ConfigurationBindingBlocker =
  | 'profiles-active'
  | 'rpa-active'
  | 'unsupported-schema'
  | 'invalid-references'
  | 'bound-to-other-user'
  | 'local-migration-required';

/** 本地预检与当前归属的统一视图，不携带任何配置正文。 */
export interface LocalConfigurationBindingView {
  localWorkspaceId: Uuid;
  status: LocalConfigurationBindingStatus;
  resourceCounts: ConfigurationResourceCounts;
  binding?: ConfigurationBinding;
  blockers: ConfigurationBindingBlocker[];
}
