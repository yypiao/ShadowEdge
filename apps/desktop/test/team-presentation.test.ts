import { describe, expect, it } from 'vitest';
import type { ProfileGroup } from '@shadowedge/core';
import {
  canAssignRole,
  canManageMember,
  scopeSummary,
} from '../src/renderer/pages/team-presentation.js';

const groups: ProfileGroup[] = [
  { id: 'group-a', orgId: 'local', name: '北美运营组', createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
  { id: 'group-b', orgId: 'local', name: '英国运营组', createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
];

describe('团队角色展示规则', () => {
  it('所有者可以分配管理员及以下角色，管理员不能分配管理员', () => {
    expect(canAssignRole('owner', 'admin')).toBe(true);
    expect(canAssignRole('owner', 'auditor')).toBe(true);
    expect(canAssignRole('admin', 'leader')).toBe(true);
    expect(canAssignRole('admin', 'admin')).toBe(false);
    expect(canAssignRole('admin', 'owner')).toBe(false);
    expect(canAssignRole('operator', 'operator')).toBe(false);
  });

  it('只有所有者能管理管理员，任何角色都不能管理所有者', () => {
    expect(canManageMember('owner', 'admin')).toBe(true);
    expect(canManageMember('admin', 'operator')).toBe(true);
    expect(canManageMember('admin', 'admin')).toBe(false);
    expect(canManageMember('owner', 'owner')).toBe(false);
  });
});

describe('环境范围摘要', () => {
  it('优先展示当前客户端可解析的分组名称', () => {
    expect(scopeSummary({ mode: 'groups', groupIds: ['group-a', 'group-b'], includeUngrouped: false }, groups))
      .toBe('北美运营组、英国运营组');
    expect(scopeSummary({ mode: 'groups', groupIds: ['group-a'], includeUngrouped: true }, groups))
      .toBe('北美运营组 + 未分组');
  });

  it('无法解析其他客户端的本地分组时展示数量，而不是“未知分组”', () => {
    expect(scopeSummary({ mode: 'groups', groupIds: ['local-a', 'local-b'], includeUngrouped: true }, []))
      .toBe('2 个指定分组 + 未分组');
  });

  it('明确处理仅未分组和空分组选择', () => {
    expect(scopeSummary({ mode: 'groups', groupIds: [], includeUngrouped: true }, groups)).toBe('仅未分组');
    expect(scopeSummary({ mode: 'groups', groupIds: [], includeUngrouped: false }, groups)).toBe('未选择分组');
    expect(scopeSummary({ mode: 'none' }, groups)).toBe('暂未授权');
  });
});
