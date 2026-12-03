import type { ErrorCode } from './errors.js';
import type { IsoDateTime, Platform, Uuid } from './types.js';

/** 组织内可授权的原子动作；个人工作区不伪装成单成员组织。 */
export const PERMISSIONS = [
  'profile:read',
  'profile:write',
  'profile:launch',
  'profile:stop',
  'profile:transfer',
  'profile:delete',
  'profile:export',
  'profile:export-cookie',
  'credential:use',
  'credential:write',
  'credential:export',
  'proxy:read',
  'proxy:use',
  'proxy:write',
  'rpa:read',
  'rpa:run',
  'rpa:publish',
  'member:manage',
  'audit:read',
  'approval:read',
  'approval:create',
  'approval:decide',
  'billing:manage',
] as const;

export type Permission = typeof PERMISSIONS[number];
export type Role = 'owner' | 'admin' | 'leader' | 'operator' | 'auditor';
export type MembershipStatus = 'invited' | 'active' | 'suspended' | 'removed';
export type OrganizationResourceType = 'organization' | SharedResourceType;
export type SharedResourceType = 'profile' | 'proxy' | 'rpa-workflow';

/**
 * 环境分组是团队的数据授权范围，不是新的资源所有权类型。
 * all 包含全部环境（含未分组）；groups 必须显式决定是否包含未分组。
 */
export type OrganizationProfileScope =
  | { mode: 'all' }
  | { mode: 'none' }
  | { mode: 'groups'; groupIds: Uuid[]; includeUngrouped: boolean };

export type AssignableRole = Exclude<Role, 'owner'>;
export type OrganizationInvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

/** 权限只能作用于对应资源；账号凭据通过所属 profile 继承授权。 */
export const PERMISSION_RESOURCE_TYPES: Readonly<Record<Permission, OrganizationResourceType>> = {
  'profile:read': 'profile',
  'profile:write': 'profile',
  'profile:launch': 'profile',
  'profile:stop': 'profile',
  'profile:transfer': 'profile',
  'profile:delete': 'profile',
  'profile:export': 'profile',
  'profile:export-cookie': 'profile',
  'credential:use': 'profile',
  'credential:write': 'profile',
  'credential:export': 'profile',
  'proxy:read': 'proxy',
  'proxy:use': 'proxy',
  'proxy:write': 'proxy',
  'rpa:read': 'rpa-workflow',
  'rpa:run': 'rpa-workflow',
  'rpa:publish': 'rpa-workflow',
  'member:manage': 'organization',
  'audit:read': 'organization',
  'approval:read': 'organization',
  'approval:create': 'organization',
  'approval:decide': 'organization',
  'billing:manage': 'organization',
};

export interface Organization {
  id: Uuid;
  name: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface Department {
  id: Uuid;
  orgId: Uuid;
  name: string;
  parentId?: Uuid;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/** Team 用于批量授权；Department 表达汇报结构，二者不能混作资源所有权。 */
export interface Team {
  id: Uuid;
  orgId: Uuid;
  departmentId?: Uuid;
  name: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface OrganizationMembership {
  id: Uuid;
  orgId: Uuid;
  userId: Uuid;
  role: Role;
  /** 显式 false 永远拒绝；true 与角色默认权限一样属于成员级授予。 */
  permissionOverrides?: Partial<Record<Permission, boolean>>;
  departmentId?: Uuid;
  teamIds: Uuid[];
  /** 成员可访问的环境范围；与角色能力共同决定最终权限。 */
  profileScope: OrganizationProfileScope;
  status: MembershipStatus;
  joinedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/** @deprecated 新代码使用 OrganizationMembership，避免与店铺账号或全局 User 混淆。 */
export type Member = OrganizationMembership;

/** 成员列表所需的最小账号摘要，不包含密码、令牌或设备密钥。 */
export interface OrganizationMemberView {
  membership: OrganizationMembership;
  email: string;
  displayName: string;
  lastSeenAt?: IsoDateTime;
}

/** 邀请列表不返回邀请 token；接受邀请所需的秘密只通过邮件链接传递。 */
export interface OrganizationInvitation {
  id: Uuid;
  orgId: Uuid;
  email: string;
  displayName?: string;
  role: AssignableRole;
  profileScope: OrganizationProfileScope;
  status: OrganizationInvitationStatus;
  invitedBy: Uuid;
  createdAt: IsoDateTime;
  expiresAt: IsoDateTime;
  acceptedAt?: IsoDateTime;
  revokedAt?: IsoDateTime;
}

export interface PendingOrganizationInvitation extends OrganizationInvitation {
  organizationName: string;
}

export interface OrganizationCurrentContext {
  organization: Organization;
  membership: OrganizationMembership;
  memberCount: number;
}

export type OrganizationCurrentResult =
  | { status: 'ready'; context: OrganizationCurrentContext }
  | { status: 'none' }
  | { status: 'suspended' };

export interface OrganizationInviteInput {
  email: string;
  displayName?: string;
  role: AssignableRole;
  profileScope: OrganizationProfileScope;
}

export interface OrganizationMemberUpdateInput {
  membershipId: Uuid;
  role?: AssignableRole;
  profileScope?: OrganizationProfileScope;
  /** 对应 membership.updatedAt，防止两个管理员互相覆盖。 */
  expectedUpdatedAt: IsoDateTime;
}

export interface OrganizationMemberStatusInput {
  membershipId: Uuid;
  status: 'active' | 'suspended';
  expectedUpdatedAt: IsoDateTime;
}

export interface OrganizationMemberRemoveInput {
  membershipId: Uuid;
  expectedUpdatedAt: IsoDateTime;
}

export interface OrganizationDirectory {
  members: OrganizationMemberView[];
  invitations: OrganizationInvitation[];
}

export interface Device {
  id: Uuid;
  orgId: Uuid;
  userId: Uuid;
  membershipId: Uuid;
  name: string;
  platform: Platform;
  appVersion?: string;
  status: 'pending' | 'active' | 'revoked';
  lastSeenAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  revokedAt?: IsoDateTime;
}

export interface ResourceGrant {
  id: Uuid;
  orgId: Uuid;
  resourceType: SharedResourceType;
  resourceId: Uuid;
  subjectType: 'member' | 'team';
  /** member 对应 membership.id，不是全局 user.id。 */
  subjectId: Uuid;
  permissions: Permission[];
  grantedBy: Uuid;
  createdAt: IsoDateTime;
  revokedAt?: IsoDateTime;
}

export interface ProfileLease {
  id: Uuid;
  orgId: Uuid;
  profileId: Uuid;
  memberId: Uuid;
  deviceId: Uuid;
  /** 每次取得或接管租约时单调递增，拒绝旧持有者继续写入。 */
  fencingToken: string;
  status: 'active' | 'released' | 'revoked' | 'expired';
  acquiredAt: IsoDateTime;
  expiresAt: IsoDateTime;
  renewedAt?: IsoDateTime;
}

export interface ApprovalRequest {
  id: Uuid;
  orgId: Uuid;
  requesterId: Uuid;
  resourceType: OrganizationResourceType;
  resourceId: Uuid;
  permission: Permission;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'revoked' | 'expired';
  createdAt: IsoDateTime;
  expiresAt: IsoDateTime;
  decidedBy?: Uuid;
  decidedAt?: IsoDateTime;
}

export interface SecurityPolicyRule {
  resourceType: OrganizationResourceType;
  permission: Permission;
  effect: 'allow' | 'deny' | 'require-approval';
  /** 仅保存规范化路径模式，不记录 URL query/hash。 */
  urlPattern?: string;
}

export interface SecurityPolicy {
  id: Uuid;
  orgId: Uuid;
  name: string;
  version: number;
  status: 'draft' | 'active' | 'disabled';
  rules: SecurityPolicyRule[];
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface Notification {
  id: Uuid;
  orgId: Uuid;
  memberId: Uuid;
  kind: 'approval' | 'security' | 'lease' | 'device' | 'system';
  title: string;
  body: string;
  resource?: { type: OrganizationResourceType; id: Uuid };
  createdAt: IsoDateTime;
  readAt?: IsoDateTime;
}

export interface ResourcePermissionScope {
  resourceType: OrganizationResourceType;
  resourceId: Uuid;
  permissions: Permission[];
}

/** 只描述 API 凭据元数据；secret 和 token hash 不进入跨层契约。 */
export interface ApiCredential {
  id: Uuid;
  orgId: Uuid;
  memberId: Uuid;
  name: string;
  scopes: ResourcePermissionScope[];
  createdAt: IsoDateTime;
  expiresAt?: IsoDateTime;
  lastUsedAt?: IsoDateTime;
  revokedAt?: IsoDateTime;
}

export interface AgentJob {
  id: Uuid;
  orgId: Uuid;
  credentialId: Uuid;
  deviceId?: Uuid;
  resourceType: SharedResourceType;
  resourceId: Uuid;
  action: Permission;
  idempotencyKey: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  errorCode?: ErrorCode;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  expiresAt: IsoDateTime;
}
