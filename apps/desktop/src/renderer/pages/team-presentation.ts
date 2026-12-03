import type { OrganizationMembership, OrganizationProfileScope, ProfileGroup, Role } from '@shadowedge/core';

export const ROLE_LABELS: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  leader: '组长',
  operator: '运营',
  auditor: '审计员',
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  owner: '拥有团队全部能力，包括成员、转移和计费。',
  admin: '管理成员、环境和日常运营；不能转移所有权或管理所有者。',
  leader: '管理授权范围内的环境、店铺账号和 RPA。',
  operator: '启动和关闭获授权环境，使用账号自动填充，不能导出凭据。',
  auditor: '在授权范围内只读查看环境元数据，并可查看操作日志；不能启动环境或接触凭据。',
};

export const MEMBER_STATUS_LABELS = {
  active: '正常',
  suspended: '已停用',
  invited: '待接受',
  removed: '已移除',
} as const;

export function scopeSummary(scope: OrganizationProfileScope, groups: ProfileGroup[]): string {
  if (scope.mode === 'all') return '全部环境（含未分组）';
  if (scope.mode === 'none') return '暂未授权';
  if (scope.groupIds.length === 0) return scope.includeUngrouped ? '仅未分组' : '未选择分组';

  // 组织配置共享前，分组 ID 仍是各客户端的本地 ID。其他成员无法解析名称，
  // 此时展示数量，避免把尚未同步的分组误称为“未知分组”。
  const names = scope.groupIds
    .map((id) => groups.find((group) => group.id === id)?.name)
    .filter((name): name is string => Boolean(name));
  const label = names.length === scope.groupIds.length
    ? names.slice(0, 2).join('、') + (names.length > 2 ? ` 等 ${names.length} 个分组` : '')
    : `${scope.groupIds.length} 个指定分组`;
  return scope.includeUngrouped ? `${label} + 未分组` : label;
}

export function canAssignRole(actor: Role, target: Role): boolean {
  if (target === 'owner') return false;
  if (actor === 'owner') return true;
  return actor === 'admin' && (target === 'leader' || target === 'operator' || target === 'auditor');
}

export function canManageMember(actor: Role, target: Role): boolean {
  if (target === 'owner') return false;
  if (actor === 'owner') return target === 'admin' || target === 'leader' || target === 'operator' || target === 'auditor';
  if (actor === 'admin') return target === 'leader' || target === 'operator' || target === 'auditor';
  return false;
}

export function isManager(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}

export function formatMemberDate(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function membershipDisplayName(membership: OrganizationMembership, email: string, displayName: string): string {
  return displayName.trim() || email.split('@')[0] || membership.userId;
}
