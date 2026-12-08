import { randomUUID } from 'node:crypto';
import { isUuid } from '@shadowedge/core';
import type { Uuid } from '@shadowedge/core';
import { allRows, type ShadowEdgeDb } from './db.js';


interface ProfileProxyReferencesRow {
  id: string;
  proxy_upstream_ids: string | null;
  backup_proxy_upstream_ids: string | null;
}

/**
 * 早期代理 ID 常由节点名、主机或批量序号派生，不同设备可能指向不同凭据。
 * 仅在生产启动时收敛：保留 sync_resource_state 中的旧 ID，让下一次同步把旧云端记录删除，
 * 新 ID 则作为新资源上传。环境主键与 profile 目录不在此处改动。
 */
export function normalizeProxyIds(handle: ShadowEdgeDb): Map<string, Uuid> {
  const rows = allRows<{ id: string }>(handle.db, 'SELECT id FROM proxies ORDER BY rowid');
  const mappings = new Map<string, Uuid>();
  const used = new Set(rows.map((row) => row.id));
  for (const row of rows) {
    if (isUuid(row.id)) continue;
    let next = randomUUID();
    while (used.has(next)) next = randomUUID();
    used.add(next);
    mappings.set(row.id, next);
  }
  if (mappings.size === 0) return mappings;

  handle.transaction(() => {
    for (const [oldId, newId] of mappings) {
      handle.db.prepare('UPDATE proxies SET id=? WHERE id=?').run(newId, oldId);
      handle.db.prepare('UPDATE proxies SET upstream_id=? WHERE upstream_id=?').run(newId, oldId);
      for (const column of ['proxy_id', 'proxy_upstream_id', 'backup_proxy_id', 'backup_proxy_upstream_id']) {
        handle.db.prepare(`UPDATE profiles SET ${column}=? WHERE ${column}=?`).run(newId, oldId);
      }
      handle.db.prepare("DELETE FROM sync_conflicts WHERE resource_type='proxy' AND resource_id=?").run(oldId);
    }

    const profiles = allRows<ProfileProxyReferencesRow>(
      handle.db,
      'SELECT id,proxy_upstream_ids,backup_proxy_upstream_ids FROM profiles',
    );
    const update = handle.db.prepare(
      'UPDATE profiles SET proxy_upstream_ids=?,backup_proxy_upstream_ids=? WHERE id=?',
    );
    for (const profile of profiles) {
      const primary = remapIdList(profile.proxy_upstream_ids, mappings);
      const backup = remapIdList(profile.backup_proxy_upstream_ids, mappings);
      if (primary !== profile.proxy_upstream_ids || backup !== profile.backup_proxy_upstream_ids) {
        update.run(primary, backup, profile.id);
      }
    }

    // 未完成的首次绑定快照仍加密保存旧引用，不能继续提交；下次同步会从当前本地资源重建。
    handle.db.prepare("DELETE FROM meta WHERE key IN ('personal_sync_staging','personal_sync_idempotency')").run();
  });
  return mappings;
}

function remapIdList(raw: string | null, mappings: Map<string, Uuid>): string | null {
  if (!raw) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === 'string')) return raw;
    return JSON.stringify(parsed.map((id) => mappings.get(id) ?? id));
  } catch {
    return raw;
  }
}
