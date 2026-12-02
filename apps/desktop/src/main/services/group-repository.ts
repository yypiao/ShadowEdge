import type { ProfileGroup, ProfileGroupInput, Uuid } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { allRows, getRow, localWorkspaceId, type ShadowEdgeDb } from './db.js';

interface GroupRow {
  id: string;
  workspace_id: string | null;
  org_id: string;
  name: string;
  color: string | null;
  created_at: string;
  updated_at: string;
}

function toGroup(row: GroupRow): ProfileGroup {
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? undefined,
    orgId: row.org_id,
    name: row.name,
    color: row.color ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class GroupRepository {
  private readonly workspaceId: string;

  constructor(private readonly handle: ShadowEdgeDb) {
    this.workspaceId = localWorkspaceId(handle);
  }

  list(): ProfileGroup[] {
    return allRows<GroupRow>(
      this.handle.db,
      'SELECT * FROM profile_groups WHERE workspace_id = ? ORDER BY name',
      this.workspaceId,
    ).map(toGroup);
  }

  get(id: Uuid): ProfileGroup | undefined {
    const row = getRow<GroupRow>(
      this.handle.db,
      'SELECT * FROM profile_groups WHERE id = ? AND workspace_id = ?',
      id,
      this.workspaceId,
    );
    return row ? toGroup(row) : undefined;
  }

  save(input: ProfileGroupInput, id: Uuid): ProfileGroup {
    const raw = getRow<Pick<GroupRow, 'workspace_id'>>(
      this.handle.db,
      'SELECT workspace_id FROM profile_groups WHERE id = ?',
      id,
    );
    if (raw && raw.workspace_id !== this.workspaceId) {
      throw new ShadowEdgeError('E_PROFILE_GROUP_NOT_FOUND', '分组不存在或不属于当前工作区');
    }
    const name = input.name.trim();
    if (!name || name.length > 80) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '分组名称长度必须为 1–80 个字符');
    }
    if (input.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(input.color)) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '分组颜色必须是 #RRGGBB 格式');
    }
    const existing = this.get(id);
    const now = new Date().toISOString();
    const group: ProfileGroup = {
      id,
      workspaceId: this.workspaceId,
      orgId: existing?.orgId ?? 'local',
      name,
      color: input.color,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    try {
      this.handle.db.prepare(
        `INSERT INTO profile_groups (id, workspace_id, org_id, name, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id, name=excluded.name, color=excluded.color,
           updated_at=excluded.updated_at`,
      ).run(group.id, group.workspaceId ?? null, group.orgId, group.name, group.color ?? null, group.createdAt, group.updatedAt);
    } catch (error) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '分组名称已存在或无法保存', { cause: error });
    }
    return group;
  }

  delete(id: Uuid): void {
    this.handle.db.prepare('DELETE FROM profile_groups WHERE id = ? AND workspace_id = ?').run(id, this.workspaceId);
  }
}
