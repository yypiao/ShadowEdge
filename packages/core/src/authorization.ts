import {
  PERMISSIONS,
  PERMISSION_RESOURCE_TYPES,
  type ApprovalRequest,
  type OrganizationMembership,
  type OrganizationResourceType,
  type Permission,
  type ResourceGrant,
  type Role,
} from './organization.js';
import type { Uuid } from './types.js';

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  owner: PERMISSIONS,
  admin: [
    'profile:read', 'profile:write', 'profile:launch', 'profile:stop', 'profile:delete',
    'profile:export', 'profile:export-cookie', 'credential:use', 'credential:write', 'credential:export',
    'proxy:read', 'proxy:use', 'proxy:write', 'rpa:read', 'rpa:run', 'rpa:publish',
    'member:manage', 'audit:read', 'approval:read', 'approval:create', 'approval:decide',
  ],
  leader: [
    'profile:read', 'profile:write', 'profile:launch', 'profile:stop',
    'credential:use', 'credential:write', 'proxy:read', 'proxy:use',
    'rpa:read', 'rpa:run', 'rpa:publish', 'audit:read',
    'approval:read', 'approval:create', 'approval:decide',
  ],
  operator: [
    'profile:read', 'profile:launch', 'profile:stop', 'credential:use',
    'proxy:read', 'proxy:use', 'rpa:read', 'rpa:run', 'approval:read', 'approval:create',
  ],
  auditor: ['profile:read', 'proxy:read', 'rpa:read', 'audit:read', 'approval:read'],
};

export interface AuthorizationResource {
  orgId: Uuid;
  type: OrganizationResourceType;
  id: Uuid;
}

export interface OrganizationAuthorizationInput {
  membership?: OrganizationMembership;
  resource: AuthorizationResource;
  permission: Permission;
  grants?: readonly ResourceGrant[];
  approvals?: readonly ApprovalRequest[];
  /** 由调用方注入，确保过期判定可重复测试。 */
  now: string;
}

/** 角色与成员覆盖只计算候选权限；组织、状态和资源边界由 hasOrganizationPermission 强制执行。 */
export function resolveMembershipPermissions(membership: OrganizationMembership): Permission[] {
  return PERMISSIONS.filter((permission) =>
    membership.permissionOverrides?.[permission] ?? ROLE_PERMISSIONS[membership.role].includes(permission),
  );
}

/**
 * 显式拒绝优先；leader/operator 的共享资源权限必须由 ACL 限定到具体资源。
 * ACL 不能突破角色能力，未过期审批可以在指定资源上临时提升，但不能跨组织或绕过成员停用。
 * 个人工作区鉴权不得调用此函数伪造组织成员身份。
 */
export function hasOrganizationPermission(input: OrganizationAuthorizationInput): boolean {
  const { membership, resource, permission } = input;
  if (!membership || membership.status !== 'active' || membership.orgId !== resource.orgId) return false;
  if (PERMISSION_RESOURCE_TYPES[permission] !== resource.type) return false;
  const override = membership.permissionOverrides?.[permission];
  if (override === false) return false;
  if (override === true) return true;
  const roleAllows = ROLE_PERMISSIONS[membership.role].includes(permission);
  if (roleAllows && hasDirectResourceAccess(membership.role, resource.type, permission)) return true;

  const grant = roleAllows && (input.grants?.some((candidate) =>
    candidate.orgId === resource.orgId
    && candidate.resourceType === resource.type
    && candidate.resourceId === resource.id
    && candidate.revokedAt === undefined
    && candidate.permissions.includes(permission)
    && (
      (candidate.subjectType === 'member' && candidate.subjectId === membership.id)
      || (candidate.subjectType === 'team' && membership.teamIds.includes(candidate.subjectId))
    ),
  ) ?? false);
  if (grant) return true;

  return input.approvals?.some((approval) =>
    approval.status === 'approved'
    && approval.requesterId === membership.id
    && approval.orgId === resource.orgId
    && approval.resourceType === resource.type
    && approval.resourceId === resource.id
    && approval.permission === permission
    && isUnexpired(approval, input.now),
  ) ?? false;
}

function hasDirectResourceAccess(
  role: Role,
  resourceType: OrganizationResourceType,
  permission: Permission,
): boolean {
  if (resourceType === 'organization' || role === 'owner' || role === 'admin') return true;
  return role === 'auditor' && permission.endsWith(':read');
}

function isUnexpired(approval: ApprovalRequest, now: string): boolean {
  const expiresAt = Date.parse(approval.expiresAt);
  const current = Date.parse(now);
  return Number.isFinite(expiresAt) && Number.isFinite(current) && expiresAt > current;
}
