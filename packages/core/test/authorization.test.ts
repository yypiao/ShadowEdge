import { describe, expect, it } from 'vitest';
import {
  hasOrganizationPermission,
  PERMISSIONS,
  resolveMembershipPermissions,
  ROLE_PERMISSIONS,
  type ApprovalRequest,
  type OrganizationMembership,
  type Permission,
  type ResourceGrant,
  type Role,
} from '../src/index.js';

const NOW = '2026-12-02T03:00:00.000Z';
const RESOURCE = { orgId: 'org-a', type: 'profile', id: 'profile-a' } as const;

function membership(role: Role, overrides?: Partial<Record<Permission, boolean>>): OrganizationMembership {
  return {
    id: 'membership-a', orgId: 'org-a', userId: 'user-a', role, permissionOverrides: overrides,
    teamIds: ['team-a'], profileScope: { mode: 'none' }, status: 'active', createdAt: NOW, updatedAt: NOW,
  };
}

function grant(overrides: Partial<ResourceGrant> = {}): ResourceGrant {
  return {
    id: 'grant-a', orgId: 'org-a', resourceType: 'profile', resourceId: 'profile-a',
    subjectType: 'member', subjectId: 'membership-a', permissions: ['profile:write'],
    grantedBy: 'membership-owner', createdAt: NOW, ...overrides,
  };
}

function approval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'approval-a', orgId: 'org-a', requesterId: 'membership-a', resourceType: 'profile',
    resourceId: 'profile-a', permission: 'profile:export', reason: '一次性导出审计',
    status: 'approved', createdAt: NOW, expiresAt: '2026-12-02T04:00:00.000Z',
    decidedBy: 'membership-owner', decidedAt: NOW, ...overrides,
  };
}

describe('组织权限真值表', () => {
  it('owner 拥有全部能力，operator 可获凭据使用授权但不能导出，auditor 只读', () => {
    expect(ROLE_PERMISSIONS.owner).toEqual(PERMISSIONS);
    expect(ROLE_PERMISSIONS.admin).not.toContain('profile:transfer');
    expect(ROLE_PERMISSIONS.admin).not.toContain('billing:manage');
    expect(ROLE_PERMISSIONS.admin).not.toContain('profile:export-cookie');
    expect(ROLE_PERMISSIONS.admin).not.toContain('credential:export');
    expect(ROLE_PERMISSIONS.operator).toContain('profile:launch');
    expect(ROLE_PERMISSIONS.operator).toContain('credential:use');
    expect(ROLE_PERMISSIONS.operator).not.toContain('profile:export-cookie');
    expect(ROLE_PERMISSIONS.operator).not.toContain('credential:export');
    expect(ROLE_PERMISSIONS.auditor).toContain('audit:read');
    expect(ROLE_PERMISSIONS.auditor).not.toContain('profile:launch');
  });

  it('成员覆盖在角色默认值之后计算，并支持显式授予和撤销', () => {
    expect(resolveMembershipPermissions(membership('operator', { 'profile:write': true }))).toContain('profile:write');
    expect(resolveMembershipPermissions(membership('admin', { 'profile:launch': false }))).not.toContain('profile:launch');
    expect(hasOrganizationPermission({ membership: membership('admin', { 'profile:launch': false }), resource: RESOURCE, permission: 'profile:launch', now: NOW })).toBe(false);
  });

  it('成员与团队 ACL 只补充指定资源的权限', () => {
    const base = { membership: membership('leader'), resource: RESOURCE, permission: 'profile:write', now: NOW } as const;
    expect(hasOrganizationPermission({ ...base, grants: [grant()] })).toBe(true);
    expect(hasOrganizationPermission({ ...base, grants: [grant({ subjectType: 'team', subjectId: 'team-a' })] })).toBe(true);
    expect(hasOrganizationPermission({ ...base, grants: [grant({ resourceId: 'profile-b' })] })).toBe(false);
    expect(hasOrganizationPermission({ ...base, grants: [grant({ subjectId: 'membership-b' })] })).toBe(false);
    expect(hasOrganizationPermission({ ...base, grants: [grant({ revokedAt: NOW })] })).toBe(false);
  });

  it('临时审批只授予申请人、指定动作和有效期内的权限', () => {
    const base = { membership: membership('operator'), resource: RESOURCE, permission: 'profile:export', now: NOW } as const;
    expect(hasOrganizationPermission({ ...base, approvals: [approval()] })).toBe(true);
    expect(hasOrganizationPermission({ ...base, approvals: [approval({ status: 'pending' })] })).toBe(false);
    expect(hasOrganizationPermission({ ...base, approvals: [approval({ requesterId: 'membership-b' })] })).toBe(false);
    expect(hasOrganizationPermission({ ...base, approvals: [approval({ permission: 'profile:delete' })] })).toBe(false);
    expect(hasOrganizationPermission({ ...base, approvals: [approval({ expiresAt: NOW })] })).toBe(false);
    expect(hasOrganizationPermission({ ...base, approvals: [approval({ expiresAt: 'invalid' })] })).toBe(false);
  });

  it('显式撤销优先于 ACL 和有效审批', () => {
    const member = membership('leader', { 'profile:write': false });
    expect(hasOrganizationPermission({
      membership: member, resource: RESOURCE, permission: 'profile:write', now: NOW,
      grants: [grant()], approvals: [approval({ permission: 'profile:write' })],
    })).toBe(false);
  });

  it('无成员身份、停用成员和跨组织资源始终拒绝', () => {
    expect(hasOrganizationPermission({ resource: RESOURCE, permission: 'profile:read', now: NOW })).toBe(false);
    expect(hasOrganizationPermission({
      membership: { ...membership('owner'), status: 'suspended' }, resource: RESOURCE,
      permission: 'profile:read', grants: [grant()], now: NOW,
    })).toBe(false);
    expect(hasOrganizationPermission({
      membership: membership('owner'), resource: { ...RESOURCE, orgId: 'org-b' },
      permission: 'profile:read', grants: [grant({ orgId: 'org-b' })], now: NOW,
    })).toBe(false);
  });

  it('权限与资源类型必须匹配，凭据权限只从所属环境继承', () => {
    expect(hasOrganizationPermission({
      membership: membership('owner'), resource: { orgId: 'org-a', type: 'proxy', id: 'proxy-a' },
      permission: 'profile:read', now: NOW,
    })).toBe(false);
    expect(hasOrganizationPermission({
      membership: membership('operator'), resource: RESOURCE, permission: 'credential:use', now: NOW,
      grants: [grant({ permissions: ['credential:use'] })],
    })).toBe(true);
    expect(hasOrganizationPermission({
      membership: membership('owner'), resource: { orgId: 'org-a', type: 'organization', id: 'org-a' },
      permission: 'credential:use', now: NOW,
    })).toBe(false);
  });

  it('leader/operator 默认不能访问未授权环境，ACL 也不能突破角色能力', () => {
    const operator = membership('operator');
    expect(hasOrganizationPermission({
      membership: operator, resource: RESOURCE, permission: 'profile:launch', now: NOW,
    })).toBe(false);
    expect(hasOrganizationPermission({
      membership: operator, resource: RESOURCE, permission: 'profile:launch', now: NOW,
      grants: [grant({ permissions: ['profile:launch'] })],
    })).toBe(true);
    expect(hasOrganizationPermission({
      membership: operator, resource: RESOURCE, permission: 'profile:export-cookie', now: NOW,
      grants: [grant({ permissions: ['profile:export-cookie'] })],
    })).toBe(false);
    expect(hasOrganizationPermission({
      membership: membership('admin'), resource: RESOURCE, permission: 'profile:launch', now: NOW,
    })).toBe(true);
    expect(hasOrganizationPermission({
      membership: membership('auditor'), resource: RESOURCE, permission: 'profile:read', now: NOW,
    })).toBe(false);
  });

  it('按成员分组范围限制 leader/operator，owner/admin 保持全量管理范围', () => {
    const scoped = membership('operator');
    scoped.profileScope = { mode: 'groups', groupIds: ['group-a'], includeUngrouped: false };
    const inGroup = { ...RESOURCE, profileGroupId: 'group-a' };
    const otherGroup = { ...RESOURCE, profileGroupId: 'group-b' };
    const ungrouped = { ...RESOURCE, profileUngrouped: true };
    const base = { membership: scoped, permission: 'profile:launch', now: NOW } as const;

    expect(hasOrganizationPermission({ ...base, resource: inGroup })).toBe(true);
    expect(hasOrganizationPermission({ ...base, resource: otherGroup })).toBe(false);
    expect(hasOrganizationPermission({ ...base, resource: ungrouped })).toBe(false);
    expect(hasOrganizationPermission({ ...base, resource: { ...RESOURCE } })).toBe(false);
    expect(hasOrganizationPermission({
      ...base,
      resource: ungrouped,
      membership: { ...scoped, profileScope: { mode: 'groups', groupIds: ['group-a'], includeUngrouped: true } },
    })).toBe(true);
    expect(hasOrganizationPermission({
      ...base,
      resource: otherGroup,
      membership: { ...scoped, profileScope: { mode: 'none' } },
    })).toBe(false);
    expect(hasOrganizationPermission({ ...base, resource: otherGroup, membership: membership('admin') })).toBe(true);

    const auditor = { ...membership('auditor'), profileScope: scoped.profileScope };
    expect(hasOrganizationPermission({ ...base, membership: auditor, resource: inGroup, permission: 'profile:read' })).toBe(true);
    expect(hasOrganizationPermission({ ...base, membership: auditor, resource: otherGroup, permission: 'profile:read' })).toBe(false);
  });
});
