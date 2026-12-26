import type { BrowserProfile, ProxyResourceRoute, ProxyResourceRouteInput, Uuid } from '@shadowedge/core';
import {
  getBackupUpstreamIds,
  getProfileUpstreamIds,
  normalizeUpstreamIds,
  resolveFingerprintInjectionVersion,
  ShadowEdgeError,
} from '@shadowedge/core';
import { allRows, getRow, localWorkspaceId, type ShadowEdgeDb } from './db.js';

interface ProfileRow {
  id: string;
  display_order: number | null;
  workspace_id: string | null;
  org_id: string;
  name: string;
  appearance: string | null;
  platform_tag: string | null;
  platform_site_id: string | null;
  lankun_profile_id: string | null;
  tiktok_shop_id: string | null;
  shop_region: string | null;
  platform_policy_version: string | null;
  kernel_version: string | null;
  kernel_upgrade_source_id: string | null;
  injection_version: string | null;
  group_id: string | null;
  tags: string;
  favorite: number;
  allow_multi_open: number | null;
  provisioning_mode: string | null;
  managed_device: string | null;
  deleted_at: string | null;
  kernel: string;
  fingerprint: string;
  catalog_version: string | null;
  proxy_id: string | null;
  proxy_upstream_id: string | null;
  proxy_upstream_ids: string | null;
  backup_proxy_id: string | null;
  backup_proxy_upstream_id: string | null;
  backup_proxy_upstream_ids: string | null;
  proxy_failover_enabled: number;
  owner_id: string;
  shared_with: string;
  storage: string;
  startup_urls: string;
  notes: string | null;
  status: string;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ProxyResourceRouteRow {
  profile_id: string;
  scheme: 'http' | 'https';
  host: string;
  port: number;
  mode: 'backup-only';
  source: 'manual' | 'learned';
  evidence_count: number;
  last_evidence_at: string | null;
  created_at: string;
  updated_at: string;
}

function rowToProxyResourceRoute(row: ProxyResourceRouteRow): ProxyResourceRoute {
  return {
    profileId: row.profile_id,
    scheme: row.scheme,
    host: row.host,
    port: row.port,
    mode: row.mode,
    source: row.source,
    evidenceCount: row.evidence_count,
    lastEvidenceAt: row.last_evidence_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToProfile(row: ProfileRow): BrowserProfile {
  const storedPrimaryIds = row.proxy_upstream_ids === null
    ? (row.proxy_upstream_id ? [row.proxy_upstream_id] : [])
    : normalizeUpstreamIds(JSON.parse(row.proxy_upstream_ids) as unknown);
  const proxyUpstreamIds = storedPrimaryIds.length === 0 && row.proxy_upstream_id
    ? [row.proxy_upstream_id] : storedPrimaryIds;
  const storedBackupIds = row.backup_proxy_upstream_ids === null
    ? (row.backup_proxy_upstream_id ? [row.backup_proxy_upstream_id] : [])
    : normalizeUpstreamIds(JSON.parse(row.backup_proxy_upstream_ids) as unknown);
  const backupProxyUpstreamIds = storedBackupIds.length === 0 && row.backup_proxy_upstream_id
    ? [row.backup_proxy_upstream_id] : storedBackupIds;
  return {
    id: row.id,
    displayOrder: row.display_order ?? undefined,
    workspaceId: row.workspace_id ?? undefined,
    orgId: row.org_id,
    name: row.name,
    appearance: row.appearance ? JSON.parse(row.appearance) as BrowserProfile['appearance'] : undefined,
    platformTag: row.platform_tag ?? undefined,
    platformSiteId: row.platform_site_id ?? undefined,
    lankunProfileId: row.lankun_profile_id ?? undefined,
    tiktokShopId: row.tiktok_shop_id ?? undefined,
    shopId: row.tiktok_shop_id ?? undefined,
    shopRegion: row.shop_region ?? undefined,
    region: row.shop_region ?? undefined,
    platformPolicyVersion: row.platform_policy_version ?? undefined,
    kernelVersion: row.kernel_version ?? undefined,
    kernelUpgradeSourceId: row.kernel_upgrade_source_id ?? undefined,
    injectionVersion: resolveFingerprintInjectionVersion(row.injection_version ?? undefined),
    groupId: row.group_id ?? undefined,
    tags: JSON.parse(row.tags || '[]') as string[],
    favorite: row.favorite === 1,
    allowMultiOpen: row.allow_multi_open === null ? true : row.allow_multi_open !== 0,
    provisioningMode: row.provisioning_mode === 'managed' ? 'managed' : 'custom',
    managedDevice: row.managed_device
      ? JSON.parse(row.managed_device) as BrowserProfile['managedDevice']
      : undefined,
    deletedAt: row.deleted_at ?? undefined,
    kernel: row.kernel as BrowserProfile['kernel'],
    fingerprint: rowToFingerprint(row),
    proxyId: row.proxy_id ?? undefined,
    proxyUpstreamIds,
    proxyUpstreamId: proxyUpstreamIds.at(-1),
    backupProxyId: row.backup_proxy_id ?? undefined,
    backupProxyUpstreamIds,
    backupProxyUpstreamId: backupProxyUpstreamIds.at(-1),
    proxyFailover: row.backup_proxy_id ? { enabled: row.proxy_failover_enabled !== 0 } : undefined,
    ownerId: row.owner_id,
    sharedWith: JSON.parse(row.shared_with) as BrowserProfile['sharedWith'],
    storage: rowToStorage(row.storage),
    startupUrls: JSON.parse(row.startup_urls) as string[],
    notes: row.notes ?? undefined,
    status: row.status === 'syncing' ? 'idle' : row.status as BrowserProfile['status'],
    lastUsedAt: row.last_used_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToFingerprint(row: ProfileRow): BrowserProfile['fingerprint'] {
  const fingerprint = JSON.parse(row.fingerprint) as BrowserProfile['fingerprint'];
  // 迁移前的极端旧快照兜底；正常迁移已在 DB 层完成并记录日志。
  fingerprint.catalogVersion ??= row.catalog_version ?? '131.0.6778.86';
  return fingerprint;
}

/** 环境仓储：BrowserProfile 的 SQLite 持久化。fingerprint 整列 JSON 存储，保证逐字节可复现。 */
export class ProfileRepository {
  private readonly workspaceId: string;

  constructor(private readonly handle: ShadowEdgeDb) {
    this.workspaceId = localWorkspaceId(handle);
  }

  transaction<T>(fn: () => T): T {
    return this.handle.transaction(fn);
  }

  list(query?: { groupId?: Uuid; keyword?: string; tag?: string; view?: 'active' | 'trash' }): BrowserProfile[] {
    const deleted = query?.view === 'trash' ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL';
    const rows = allRows<ProfileRow>(
      this.handle.db,
      `SELECT * FROM profiles WHERE ${deleted} AND workspace_id = ?
       ORDER BY display_order ASC, created_at ASC, id ASC`,
      this.workspaceId,
    );
    const keyword = query?.keyword?.trim().toLowerCase();
    return rows.map(rowToProfile).filter((profile) =>
      (!query?.groupId || profile.groupId === query.groupId) &&
      (!query?.tag || profile.tags.includes(query.tag)) &&
      (!keyword || profile.name.toLowerCase().includes(keyword) || profile.tags.some((tag) => tag.toLowerCase().includes(keyword))),
    );
  }

  reorder(profileIds: Uuid[]): BrowserProfile[] {
    const current = this.list();
    const expected = new Set(current.map((profile) => profile.id));
    const requested = new Set(profileIds);
    if (
      profileIds.length !== current.length || requested.size !== profileIds.length ||
      profileIds.some((id) => !expected.has(id))
    ) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '排序列表已变化，请刷新后重试');
    }
    this.transaction(() => {
      const update = this.handle.db.prepare(
        'UPDATE profiles SET display_order = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
      );
      profileIds.forEach((id, index) => update.run(index + 1, id, this.workspaceId));
    });
    return this.list();
  }

  get(id: Uuid): BrowserProfile | undefined {
    const row = getRow<ProfileRow>(
      this.handle.db,
      'SELECT * FROM profiles WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
      id,
      this.workspaceId,
    );
    return row ? rowToProfile(row) : undefined;
  }

  getIncludingDeleted(id: Uuid): BrowserProfile | undefined {
    const row = getRow<ProfileRow>(
      this.handle.db,
      'SELECT * FROM profiles WHERE id = ? AND workspace_id = ?',
      id,
      this.workspaceId,
    );
    return row ? rowToProfile(row) : undefined;
  }

  /** 删除被引用代理时也要清理回收站环境，避免恢复后重新出现悬空线路。 */
  listAllIncludingDeleted(): BrowserProfile[] {
    return allRows<ProfileRow>(
      this.handle.db,
      'SELECT * FROM profiles WHERE workspace_id = ? ORDER BY created_at ASC, id ASC',
      this.workspaceId,
    ).map(rowToProfile);
  }

  listProxyResourceRoutes(profileId: Uuid): ProxyResourceRoute[] {
    return allRows<ProxyResourceRouteRow>(
      this.handle.db,
      `SELECT r.* FROM profile_proxy_resource_routes r
       JOIN profiles p ON p.id = r.profile_id
       WHERE r.profile_id = ? AND p.workspace_id = ? ORDER BY r.host, r.port`,
      profileId,
      this.workspaceId,
    ).map(rowToProxyResourceRoute);
  }

  saveProxyResourceRoute(route: ProxyResourceRoute): void {
    if (!this.get(route.profileId)) {
      throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', '环境不存在或不属于当前工作区');
    }
    this.handle.db.prepare(
      `INSERT INTO profile_proxy_resource_routes
        (profile_id, scheme, host, port, mode, source, evidence_count, last_evidence_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, scheme, host, port) DO UPDATE SET
         mode=excluded.mode, source=excluded.source, evidence_count=excluded.evidence_count,
         last_evidence_at=excluded.last_evidence_at, updated_at=excluded.updated_at`,
    ).run(
      route.profileId, route.scheme, route.host, route.port, route.mode, route.source,
      route.evidenceCount, route.lastEvidenceAt ?? null, route.createdAt, route.updatedAt,
    );
  }

  deleteProxyResourceRoute(input: ProxyResourceRouteInput): void {
    const scheme = input.scheme ?? 'https';
    this.handle.db.prepare(
      `DELETE FROM profile_proxy_resource_routes
       WHERE profile_id = ? AND scheme = ? AND host = ? AND port = ?
         AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(input.profileId, scheme, input.host, input.port ?? (scheme === 'https' ? 443 : 80), this.workspaceId);
  }

  deleteAllProxyResourceRoutes(profileId: Uuid): number {
    const result = this.handle.db.prepare(
      `DELETE FROM profile_proxy_resource_routes
       WHERE profile_id = ?
         AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(profileId, this.workspaceId);
    return Number(result.changes);
  }

  save(profile: BrowserProfile): void {
    const raw = getRow<Pick<ProfileRow, 'workspace_id'>>(
      this.handle.db,
      'SELECT workspace_id FROM profiles WHERE id = ?',
      profile.id,
    );
    if (raw && raw.workspace_id !== this.workspaceId) {
      throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', '环境不存在或不属于当前工作区');
    }
    const existing = raw ? this.getIncludingDeleted(profile.id) : undefined;
    const injectionVersion = resolveFingerprintInjectionVersion(profile.injectionVersion);
    // 仓储是所有导入/同步路径的共同落点：无出口时不保留悬空前置，链长与重复项统一校验。
    const proxyUpstreamIds = profile.proxyId
      ? normalizeUpstreamIds(getProfileUpstreamIds(profile)) : [];
    const backupProxyUpstreamIds = profile.backupProxyId
      ? normalizeUpstreamIds(getBackupUpstreamIds(profile)) : [];
    const nextOrder = getRow<{ next_order: number }>(
      this.handle.db,
      'SELECT COALESCE(MAX(display_order), 0) + 1 AS next_order FROM profiles WHERE workspace_id = ?',
      this.workspaceId,
    )?.next_order ?? 1;
    profile = {
      ...profile,
      injectionVersion,
      displayOrder: existing?.displayOrder ?? nextOrder,
      workspaceId: this.workspaceId,
      orgId: existing?.orgId ?? profile.orgId,
      ownerId: existing?.ownerId ?? profile.ownerId,
      sharedWith: existing?.sharedWith ?? profile.sharedWith,
    };
    this.handle.db
      .prepare(
        `INSERT INTO profiles (id, display_order, workspace_id, org_id, name, appearance, platform_tag, platform_site_id, lankun_profile_id, tiktok_shop_id, shop_region, platform_policy_version, kernel_version, kernel_upgrade_source_id, injection_version, group_id, tags, favorite, allow_multi_open, provisioning_mode, managed_device, deleted_at, kernel, fingerprint, catalog_version, proxy_id, proxy_upstream_id, proxy_upstream_ids, backup_proxy_id, backup_proxy_upstream_id, backup_proxy_upstream_ids, proxy_failover_enabled,
           owner_id, shared_with, storage, startup_urls, notes, status, last_used_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display_order=excluded.display_order,
           workspace_id=excluded.workspace_id, org_id=excluded.org_id, name=excluded.name, appearance=excluded.appearance,
           platform_tag=excluded.platform_tag,
           platform_site_id=excluded.platform_site_id, platform_policy_version=excluded.platform_policy_version,
           lankun_profile_id=excluded.lankun_profile_id,
           tiktok_shop_id=excluded.tiktok_shop_id, shop_region=excluded.shop_region,
           kernel_version=excluded.kernel_version,
           kernel_upgrade_source_id=excluded.kernel_upgrade_source_id,
           injection_version=excluded.injection_version,
           group_id=excluded.group_id, tags=excluded.tags, favorite=excluded.favorite, allow_multi_open=excluded.allow_multi_open, provisioning_mode=excluded.provisioning_mode, managed_device=excluded.managed_device, deleted_at=excluded.deleted_at, kernel=excluded.kernel, fingerprint=excluded.fingerprint,
           catalog_version=excluded.catalog_version, proxy_id=excluded.proxy_id,
           proxy_upstream_id=excluded.proxy_upstream_id, proxy_upstream_ids=excluded.proxy_upstream_ids,
           backup_proxy_id=excluded.backup_proxy_id, backup_proxy_upstream_id=excluded.backup_proxy_upstream_id,
           backup_proxy_upstream_ids=excluded.backup_proxy_upstream_ids,
           proxy_failover_enabled=excluded.proxy_failover_enabled,
           owner_id=excluded.owner_id, shared_with=excluded.shared_with,
           storage=excluded.storage, startup_urls=excluded.startup_urls, notes=excluded.notes,
           status=excluded.status, last_used_at=excluded.last_used_at, updated_at=excluded.updated_at`,
      )
      .run(
        profile.id,
        profile.displayOrder ?? nextOrder,
        this.workspaceId,
        profile.orgId,
        profile.name,
        profile.appearance ? JSON.stringify(profile.appearance) : null,
        profile.platformTag ?? null,
        profile.platformSiteId ?? null,
        profile.lankunProfileId ?? null,
        profile.tiktokShopId ?? profile.shopId ?? null,
        profile.shopRegion ?? profile.region ?? null,
        profile.platformPolicyVersion ?? null,
        profile.kernelVersion ?? null,
        profile.kernelUpgradeSourceId ?? null,
        injectionVersion,
        profile.groupId ?? null,
        JSON.stringify(profile.tags ?? []),
        profile.favorite ? 1 : 0,
        profile.allowMultiOpen === false ? 0 : 1,
        profile.provisioningMode === 'managed' ? 'managed' : 'custom',
        profile.managedDevice ? JSON.stringify(profile.managedDevice) : null,
        profile.deletedAt ?? null,
        profile.kernel,
        JSON.stringify(profile.fingerprint),
        profile.fingerprint.catalogVersion,
        profile.proxyId ?? null,
        proxyUpstreamIds.at(-1) ?? null,
        JSON.stringify(proxyUpstreamIds),
        profile.backupProxyId ?? null,
        backupProxyUpstreamIds.at(-1) ?? null,
        JSON.stringify(backupProxyUpstreamIds),
        profile.proxyFailover?.enabled === false ? 0 : 1,
        profile.ownerId,
        JSON.stringify(profile.sharedWith),
        JSON.stringify(profile.storage),
        JSON.stringify(profile.startupUrls),
        profile.notes ?? null,
        profile.status,
        profile.lastUsedAt ?? null,
        profile.createdAt,
        profile.updatedAt,
      );
  }

  /** 仅在迁移或首次引入签名分发时回填；已有固定版本永不覆盖。 */
  pinMissingKernelVersions(version: string | undefined): number {
    if (!version) return 0;
    const missing = allRows<{ id: string }>(
      this.handle.db,
      'SELECT id FROM profiles WHERE kernel_version IS NULL AND workspace_id = ?',
      this.workspaceId,
    );
    if (missing.length === 0) return 0;
    return this.transaction(() => {
      const update = this.handle.db.prepare(
        'UPDATE profiles SET kernel_version = ? WHERE id = ? AND kernel_version IS NULL AND workspace_id = ?',
      );
      const audit = this.handle.db.prepare(
        "INSERT INTO audit_local (at, actor, action, target_type, target_id, detail) VALUES (?, 'system', 'migration:kernel-version', 'profile', ?, ?)",
      );
      let count = 0;
      for (const row of missing) {
        update.run(version, row.id, this.workspaceId);
        audit.run(new Date().toISOString(), row.id, JSON.stringify({ kernelVersion: version }));
        count += 1;
      }
      return count;
    });
  }

  moveToTrash(id: Uuid, at: string): void {
    this.handle.db.prepare(
      "UPDATE profiles SET deleted_at = ?, status = 'idle', updated_at = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL",
    ).run(at, at, id, this.workspaceId);
  }

  transferOwner(id: Uuid, toUserId: Uuid, at: string): BrowserProfile | undefined {
    this.handle.db.prepare(
      'UPDATE profiles SET owner_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
    ).run(toUserId, at, id, this.workspaceId);
    return this.get(id);
  }

  countActiveCustomProfiles(): number {
    return getRow<{ count: number }>(
      this.handle.db,
      "SELECT COUNT(*) AS count FROM profiles WHERE workspace_id = ? AND deleted_at IS NULL AND COALESCE(provisioning_mode, 'custom') != 'managed'",
      this.workspaceId,
    )?.count ?? 0;
  }

  restore(id: Uuid, at: string): void {
    this.handle.db.prepare(
      'UPDATE profiles SET deleted_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?',
    ).run(at, id, this.workspaceId);
  }

  delete(id: Uuid): void {
    this.handle.db.prepare('DELETE FROM profiles WHERE id = ? AND workspace_id = ?').run(id, this.workspaceId);
  }

  clearGroup(groupId: Uuid): void {
    this.handle.db.prepare(
      'UPDATE profiles SET group_id = NULL WHERE group_id = ? AND workspace_id = ?',
    ).run(groupId, this.workspaceId);
  }

  /** 进程重启后没有可恢复的运行上下文，持久化的活跃状态必须统一归零。 */
  resetActiveStatuses(): number {
    const result = this.handle.db
      .prepare("UPDATE profiles SET status = 'idle' WHERE status IN ('running', 'launching', 'syncing') AND workspace_id = ?")
      .run(this.workspaceId);
    return Number(result.changes);
  }
}

function rowToStorage(value: string): BrowserProfile['storage'] {
  const storage = JSON.parse(value) as BrowserProfile['storage'];
  // 旧记录可能带 remoteRevision/syncMode；只读取仍有效的本地目录字段。
  return { userDataDir: storage.userDataDir };
}
