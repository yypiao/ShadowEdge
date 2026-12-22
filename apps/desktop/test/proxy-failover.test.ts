import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConsoleLogger, DIRECT_PROXY_ID, LOCAL_BACKUP_PROXY_ID, type ProxyCredential } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { getRow, openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

function proxy(id: string, upstreamId?: string): ProxyCredential & { password: string } {
  return {
    id, orgId: 'local', label: `proxy-${id}`, protocol: 'http', host: '127.0.0.1',
    port: 8080, username: 'user', password: `secret-${id}`, upstreamId, tags: [],
  };
}

describe('主备代理配置与持久化', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let kernel: BrowserKernel;
  let profiles: ProfileRepository;
  let proxies: ProxyRepository;
  let handlers: Handlers;
  let primaryReachable = false;
  const healthChecks: Array<{ proxyId: string; forceRefresh?: boolean; upstreamId?: string }> = [];

  beforeEach(() => {
    primaryReachable = false;
    healthChecks.length = 0;
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-failover-'));
    handle = openDatabase(':memory:');
    profiles = new ProfileRepository(handle);
    const crypto = new EnvelopeCrypto('66'.repeat(32));
    proxies = new ProxyRepository(handle, crypto);
    const driver: KernelDriver = {
      name: 'test', launch: async ({ profile }) => ({
        profileId: profile.id, startedAt: new Date().toISOString(),
        onExit: () => undefined, close: async () => undefined,
      }),
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'proxy-failover' }), emit: () => undefined,
      profileRepo: profiles, groupRepo: new GroupRepository(handle), proxyRepo: proxies,
      accountRepo: new AccountRepository(handle, crypto), rpaRepo: new RpaRepository(handle),
      storageStateRepo: new StorageStateRepository(handle, crypto), audit: new AuditLog(handle),
      sessions: new SessionRepository(handle), kernelRuntime: new KernelRuntimeService(join(dir, 'runtime'), {}),
      kernel, profilesDir: join(dir, 'profiles'),
      probeProxyHealth: async (proxyId, forceRefresh, upstreamId) => {
        healthChecks.push({ proxyId, forceRefresh, ...(upstreamId ? { upstreamId } : {}) });
        const reachable = proxyId === 'primary' && primaryReachable;
        return {
          proxyId, checkedAt: new Date().toISOString(), reachable,
          exitIp: reachable ? '203.0.113.10' : undefined,
          error: reachable ? undefined : 'controlled unavailable',
        };
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('主备配置落库，密码仅按单条 IPC 解密，删除被引用代理时自动解绑并清理固定分流', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    await handlers['proxy:upsert'](proxy('backup'));
    expect(await handlers['proxy:revealSecret']('primary')).toBe('secret-primary');
    expect(await handlers['proxy:list'](undefined)).toEqual([
      expect.not.objectContaining({ password: expect.anything() }),
      expect.not.objectContaining({ password: expect.anything() }),
    ]);

    const initial = await handlers['profile:create']({
      name: 'failover-profile', fingerprintSeed: 'failover-profile',
    });
    const created = await handlers['profile:update']({
      id: initial.id,
      patch: { proxyId: 'primary', backupProxyId: 'backup', proxyFailover: { enabled: false } },
    });
    expect(created).toMatchObject({
      proxyId: 'primary', backupProxyId: 'backup', proxyFailover: { enabled: false },
    });
    expect(profiles.get(created.id)).toMatchObject({
      proxyId: 'primary', backupProxyId: 'backup', proxyFailover: { enabled: false },
    });
    const chain = await handlers['profile:checkProxyChain'](created.id);
    expect(chain).toMatchObject({
      profileId: created.id,
      restartRequired: false,
      route: { active: 'primary', primaryProxyId: 'primary', backupProxyId: 'backup' },
    });
    // 没有配置真实服务时也必须逐跳返回失败结果，而不是让整份诊断 IPC 抛错。
    expect(chain.primary?.proxyId).toBe('primary');
    expect(chain.backup?.proxyId).toBe('backup');

    await handlers['profile:upsertProxyResourceRoute']({
      profileId: created.id, host: 'cdn.example.com',
    });
    await handlers['proxy:delete']('backup');
    expect(proxies.get('backup')).toBeUndefined();
    expect(profiles.get(created.id)).toMatchObject({
      proxyId: 'primary',
      backupProxyId: undefined,
      backupProxyUpstreamIds: [],
      proxyFailover: undefined,
    });
    expect(await handlers['profile:listProxyResourceRoutes'](created.id)).toEqual([]);
    await handlers['proxy:upsert']({ ...proxy('primary'), password: '', secretRef: 'vault:proxy-secret' });
    expect(await handlers['proxy:revealSecret']('primary')).toBeUndefined();

    await handlers['proxy:delete']('primary');
    expect(proxies.get('primary')).toBeUndefined();
    expect(profiles.get(created.id)).toMatchObject({
      proxyId: undefined,
      proxyUpstreamIds: [],
      backupProxyId: undefined,
    });
  });

  it('允许直连主线路保留备用，并拒绝主备相同、节点级前置以及非法代理', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    await handlers['proxy:upsert'](proxy('backup'));
    await expect(handlers['profile:create']({
      name: 'same', proxyId: 'primary', backupProxyId: 'primary',
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    const directWithBackup = await handlers['profile:create']({
      name: 'direct-primary-backup', proxyId: DIRECT_PROXY_ID, backupProxyId: 'backup',
    });
    expect(directWithBackup.proxyId).toBeUndefined();
    expect(directWithBackup.backupProxyId).toBe('backup');

    await expect(handlers['proxy:upsert'](proxy('chain-b', 'primary')))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    await expect(handlers['proxy:upsert']({ ...proxy('bad'), port: 0 }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
  });

  it('主备前置独立落库、参与链路检查，删除前置时只移除目标节点', async () => {
    for (const id of ['primary', 'backup', 'primary-upstream', 'backup-upstream']) {
      await handlers['proxy:upsert'](proxy(id));
    }
    const created = await handlers['profile:create']({
      name: 'profile-upstreams', fingerprintSeed: 'profile-upstreams',
      proxyId: 'primary', proxyUpstreamId: 'primary-upstream',
      backupProxyId: 'backup', backupProxyUpstreamId: 'backup-upstream',
    });
    expect(created).toMatchObject({
      proxyUpstreamId: 'primary-upstream', backupProxyUpstreamId: 'backup-upstream',
    });
    expect(profiles.get(created.id)).toMatchObject({
      proxyUpstreamId: 'primary-upstream', backupProxyUpstreamId: 'backup-upstream',
    });
    expect(proxies.get('primary')?.upstreamId).toBeUndefined();
    expect(proxies.get('backup')?.upstreamId).toBeUndefined();

    healthChecks.length = 0;
    const chain = await handlers['profile:checkProxyChain'](created.id);
    expect(chain.primaryUpstream?.proxyId).toBe('primary-upstream');
    expect(chain.backupUpstream?.proxyId).toBe('backup-upstream');
    expect(healthChecks).toEqual([
      { proxyId: 'primary', forceRefresh: true, upstreamId: 'primary-upstream' },
      { proxyId: 'primary-upstream', forceRefresh: true },
      { proxyId: 'backup', forceRefresh: true, upstreamId: 'backup-upstream' },
      { proxyId: 'backup-upstream', forceRefresh: true },
    ]);
    await handlers['proxy:delete']('primary-upstream');
    await handlers['proxy:delete']('backup-upstream');
    expect(profiles.get(created.id)).toMatchObject({
      proxyId: 'primary',
      proxyUpstreamIds: [],
      proxyUpstreamId: undefined,
      backupProxyId: 'backup',
      backupProxyUpstreamIds: [],
      backupProxyUpstreamId: undefined,
    });
    await expect(handlers['profile:create']({
      name: 'self-upstream', proxyId: 'primary', proxyUpstreamId: 'primary',
    })).rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    await expect(handlers['profile:create']({
      name: 'missing-upstream', proxyId: 'primary', proxyUpstreamId: 'missing',
    })).rejects.toMatchObject({ code: 'E_PROXY_NOT_FOUND' });

  });

  it('手动切回必须绕过健康缓存确认主链路，失败时保持原路由', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    await handlers['proxy:upsert'](proxy('backup'));
    const initial = await handlers['profile:create']({
      name: 'restore-primary', fingerprintSeed: 'restore-primary',
    });
    const profile = await handlers['profile:update']({
      id: initial.id,
      patch: { proxyId: 'primary', backupProxyId: 'backup', proxyFailover: { enabled: true } },
    });
    vi.spyOn(kernel, 'isActive').mockReturnValue(true);
    const restore = vi.spyOn(kernel, 'restorePrimaryProxy').mockReturnValue({
      profileId: profile.id, active: 'primary', primaryProxyId: 'primary', backupProxyId: 'backup',
      switchedHostCount: 0, routes: [],
    });

    await expect(handlers['profile:restorePrimaryProxy'](profile.id)).rejects.toMatchObject({
      code: 'E_PROXY_UNREACHABLE', retryable: true,
    });
    expect(restore).not.toHaveBeenCalled();
    primaryReachable = true;
    await expect(handlers['profile:restorePrimaryProxy'](profile.id)).resolves.toMatchObject({
      profileId: profile.id, active: 'primary', routes: [],
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(healthChecks.filter((item) => item.proxyId === 'primary' && item.forceRefresh === true)).toEqual([
      { proxyId: 'primary', forceRefresh: true }, { proxyId: 'primary', forceRefresh: true },
    ]);
  });

  it('固定资源规则规范化并持久化，运行中增删通过内核生效', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    await handlers['proxy:upsert'](proxy('backup'));
    const created = await handlers['profile:create']({
      name: 'resource-routes', fingerprintSeed: 'resource-routes',
      proxyId: 'primary', backupProxyId: 'backup',
    });
    const upsert = vi.spyOn(kernel, 'upsertProxyResourceRoute');
    const remove = vi.spyOn(kernel, 'removeProxyResourceRoute');
    const saved = await handlers['profile:upsertProxyResourceRoute']({
      profileId: created.id, host: 'CDN.Example.COM.',
    });
    expect(saved).toMatchObject({
      host: 'cdn.example.com', port: 443, scheme: 'https', mode: 'backup-only', source: 'manual',
    });
    expect(upsert).toHaveBeenCalledWith(saved);
    expect(await handlers['profile:listProxyResourceRoutes'](created.id)).toEqual([saved]);
    expect(new ProfileRepository(handle).listProxyResourceRoutes(created.id)).toEqual([saved]);

    await handlers['profile:deleteProxyResourceRoute']({ profileId: created.id, host: 'cdn.example.com' });
    expect(remove).toHaveBeenCalledWith(created.id, expect.objectContaining({ host: 'cdn.example.com', port: 443 }));
    expect(await handlers['profile:listProxyResourceRoutes'](created.id)).toEqual([]);
    await expect(handlers['profile:upsertProxyResourceRoute']({
      profileId: created.id, host: 'https://cdn.example.com/path',
    })).rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    const withoutBackup = await handlers['profile:create']({
      name: 'route-without-backup', fingerprintSeed: 'route-without-backup', proxyId: 'primary',
    });
    await expect(handlers['profile:upsertProxyResourceRoute']({
      profileId: withoutBackup.id, host: 'cdn.example.com',
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
  });

  it('内置本地代理无需凭据记录即可持久化、诊断，且保留 ID 不可被占用', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    const created = await handlers['profile:create']({
      name: 'local-backup', fingerprintSeed: 'local-backup',
      proxyId: 'primary', backupProxyId: LOCAL_BACKUP_PROXY_ID,
    });
    expect(created).toMatchObject({
      proxyId: 'primary', backupProxyId: LOCAL_BACKUP_PROXY_ID, proxyFailover: { enabled: true },
    });
    expect(profiles.get(created.id)?.backupProxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(proxies.get(LOCAL_BACKUP_PROXY_ID)).toBeUndefined();
    const chain = await handlers['profile:checkProxyChain'](created.id);
    expect(chain.backup).toMatchObject({ proxyId: LOCAL_BACKUP_PROXY_ID, reachable: false });
    expect(healthChecks).toContainEqual({ proxyId: LOCAL_BACKUP_PROXY_ID, forceRefresh: true });
    await expect(handlers['proxy:upsert'](proxy(LOCAL_BACKUP_PROXY_ID))).rejects.toMatchObject({
      code: 'E_PROXY_INVALID',
    });
    await expect(handlers['proxy:upsert'](proxy(DIRECT_PROXY_ID))).rejects.toMatchObject({
      code: 'E_PROXY_INVALID',
    });
    await handlers['proxy:delete']('primary');
    expect(profiles.get(created.id)).toMatchObject({
      proxyId: undefined,
      proxyUpstreamIds: [],
      backupProxyId: LOCAL_BACKUP_PROXY_ID,
    });
  });

  it('内置本地代理可作为主代理保存，主备前置分别参与链路诊断', async () => {
    for (const id of ['backup', 'primary-upstream', 'backup-upstream']) {
      await handlers['proxy:upsert'](proxy(id));
    }
    const created = await handlers['profile:create']({
      name: 'local-primary', fingerprintSeed: 'local-primary',
      proxyId: LOCAL_BACKUP_PROXY_ID, proxyUpstreamId: 'primary-upstream',
      backupProxyId: 'backup', backupProxyUpstreamId: 'backup-upstream',
    });
    expect(created).toMatchObject({
      proxyId: LOCAL_BACKUP_PROXY_ID, proxyUpstreamId: 'primary-upstream',
      backupProxyId: 'backup', backupProxyUpstreamId: 'backup-upstream',
    });
    expect(proxies.get(LOCAL_BACKUP_PROXY_ID)).toBeUndefined();

    const updated = await handlers['profile:update']({
      id: created.id,
      patch: {
        proxyId: LOCAL_BACKUP_PROXY_ID, proxyUpstreamId: 'primary-upstream',
        backupProxyUpstreamId: 'backup-upstream',
      },
    });
    expect(updated.proxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    healthChecks.length = 0;
    const chain = await handlers['profile:checkProxyChain'](created.id);
    expect(chain.primary?.proxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(chain.backup?.proxyId).toBe('backup');
    expect(healthChecks).toEqual([
      { proxyId: LOCAL_BACKUP_PROXY_ID, forceRefresh: true, upstreamId: 'primary-upstream' },
      { proxyId: 'primary-upstream', forceRefresh: true },
      { proxyId: 'backup', forceRefresh: true, upstreamId: 'backup-upstream' },
      { proxyId: 'backup-upstream', forceRefresh: true },
    ]);
  });

  it('内置本地代理可同时作为主备前置并参与各自链路诊断', async () => {
    for (const id of ['primary', 'backup']) await handlers['proxy:upsert'](proxy(id));
    const created = await handlers['profile:create']({
      name: 'local-upstreams', fingerprintSeed: 'local-upstreams',
      proxyId: 'primary', proxyUpstreamId: LOCAL_BACKUP_PROXY_ID,
      backupProxyId: 'backup', backupProxyUpstreamId: LOCAL_BACKUP_PROXY_ID,
    });
    expect(created).toMatchObject({
      proxyUpstreamId: LOCAL_BACKUP_PROXY_ID,
      backupProxyUpstreamId: LOCAL_BACKUP_PROXY_ID,
    });
    expect(proxies.get(LOCAL_BACKUP_PROXY_ID)).toBeUndefined();
    healthChecks.length = 0;
    const chain = await handlers['profile:checkProxyChain'](created.id);
    expect(chain.primaryUpstream?.proxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(chain.backupUpstream).toEqual(chain.primaryUpstream);
    expect(healthChecks).toEqual([
      { proxyId: 'primary', forceRefresh: true, upstreamId: LOCAL_BACKUP_PROXY_ID },
      { proxyId: LOCAL_BACKUP_PROXY_ID, forceRefresh: true },
      { proxyId: 'backup', forceRefresh: true, upstreamId: LOCAL_BACKUP_PROXY_ID },
    ]);
  });

  it('批量线路检测保持结果顺序，单个环境失败不会中断整批', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    const first = await handlers['profile:create']({
      name: 'batch-check-first', fingerprintSeed: 'batch-check-first', proxyId: 'primary',
    });
    const second = await handlers['profile:create']({
      name: 'batch-check-second', fingerprintSeed: 'batch-check-second', proxyId: 'primary',
    });
    healthChecks.length = 0;
    const results = await handlers['profile:checkProxyChainMany']({
      profileIds: [first.id, 'missing-profile', second.id],
    });
    expect(results.map((result) => result.ok)).toEqual([true, false, true]);
    expect(results[0]).toMatchObject({ ok: true, value: { profileId: first.id } });
    expect(results[1]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_NOT_FOUND' } });
    expect(results[2]).toMatchObject({ ok: true, value: { profileId: second.id } });
    expect(healthChecks.filter((item) => item.proxyId === 'primary')).toHaveLength(2);
  });

  it('migration 13 为旧环境补主备字段且不改变原代理', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    const created = await handlers['profile:create']({
      name: 'legacy', fingerprintSeed: 'legacy',
    });
    await handlers['profile:update']({ id: created.id, patch: { proxyId: 'primary' } });
    const path = join(dir, 'legacy.db');
    handle.db.exec(`ATTACH DATABASE '${path}' AS disk`);
    handle.db.exec('CREATE TABLE disk.profiles AS SELECT * FROM main.profiles');
    handle.db.exec('CREATE TABLE disk.schema_migrations AS SELECT * FROM main.schema_migrations');
    handle.db.exec('CREATE TABLE disk.meta AS SELECT * FROM main.meta');
    handle.db.exec('DETACH DATABASE disk');
    handle.close();

    const { DatabaseSync } = await import('node:sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec('ALTER TABLE profiles DROP COLUMN backup_proxy_id');
    legacy.exec('ALTER TABLE profiles DROP COLUMN proxy_failover_enabled');
    legacy.exec('DELETE FROM schema_migrations WHERE id = 13');
    legacy.close();

    handle = openDatabase(path);
    const restored = new ProfileRepository(handle).get(created.id);
    expect(restored).toMatchObject({ proxyId: 'primary' });
    expect(restored?.backupProxyId).toBeUndefined();
    expect(restored?.proxyFailover).toBeUndefined();
    const migrated = handle.db.prepare('SELECT backup_proxy_id, proxy_failover_enabled FROM profiles WHERE id = ?')
      .get(created.id);
    expect(migrated).toEqual({ backup_proxy_id: null, proxy_failover_enabled: 1 });
  });

  it('migration 15 从旧库升级不丢环境，固定资源规则跨磁盘关闭重开持久化', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    await handlers['proxy:upsert'](proxy('backup'));
    const created = await handlers['profile:create']({
      name: 'migration-15', fingerprintSeed: 'migration-15', proxyId: 'primary', backupProxyId: 'backup',
    });
    const path = join(dir, 'migration-15.db');
    handle.db.exec(`ATTACH DATABASE '${path}' AS disk`);
    for (const table of ['profiles', 'schema_migrations', 'meta']) {
      const sql = getRow<{ sql: string }>(handle.db, "SELECT sql FROM sqlite_master WHERE name = ?", table)?.sql;
      if (!sql) throw new Error(`missing test schema ${table}`);
      handle.db.exec(sql.replace(`CREATE TABLE ${table}`, `CREATE TABLE disk.${table}`));
      handle.db.exec(`INSERT INTO disk.${table} SELECT * FROM main.${table}`);
    }
    handle.db.exec('DETACH DATABASE disk');
    handle.close();

    const { DatabaseSync } = await import('node:sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec('DELETE FROM schema_migrations WHERE id = 15');
    legacy.close();
    handle = openDatabase(path);
    const diskProfiles = new ProfileRepository(handle);
    expect(diskProfiles.get(created.id)).toMatchObject({
      id: created.id, proxyId: 'primary', backupProxyId: 'backup',
    });
    expect(diskProfiles.listProxyResourceRoutes(created.id)).toEqual([]);
    const now = new Date().toISOString();
    diskProfiles.saveProxyResourceRoute({
      profileId: created.id, host: 'cdn.example.com', port: 443, scheme: 'https',
      mode: 'backup-only', source: 'learned', evidenceCount: 3,
      lastEvidenceAt: now, createdAt: now, updatedAt: now,
    });
    handle.close();

    handle = openDatabase(path);
    expect(new ProfileRepository(handle).listProxyResourceRoutes(created.id)).toEqual([
      expect.objectContaining({ host: 'cdn.example.com', source: 'learned', evidenceCount: 3 }),
    ]);
  });

  it('migration 17 将旧主备节点前置迁移到环境并清空节点绑定', async () => {
    for (const id of ['primary', 'backup', 'primary-upstream', 'backup-upstream']) {
      await handlers['proxy:upsert'](proxy(id));
    }
    const created = await handlers['profile:create']({
      name: 'migration-17', fingerprintSeed: 'migration-17', proxyId: 'primary', backupProxyId: 'backup',
    });
    const path = join(dir, 'migration-17.db');
    handle.db.exec(`ATTACH DATABASE '${path}' AS disk`);
    for (const table of ['profiles', 'proxies', 'schema_migrations', 'meta']) {
      const sql = getRow<{ sql: string }>(handle.db, "SELECT sql FROM sqlite_master WHERE name = ?", table)?.sql;
      if (!sql) throw new Error(`missing test schema ${table}`);
      handle.db.exec(sql.replace(`CREATE TABLE ${table}`, `CREATE TABLE disk.${table}`));
      handle.db.exec(`INSERT INTO disk.${table} SELECT * FROM main.${table}`);
    }
    handle.db.exec('DETACH DATABASE disk');
    handle.close();

    const { DatabaseSync } = await import('node:sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec('ALTER TABLE profiles DROP COLUMN proxy_upstream_id');
    legacy.exec('ALTER TABLE profiles DROP COLUMN backup_proxy_upstream_id');
    legacy.exec(`UPDATE proxies SET upstream_id = CASE id
      WHEN 'primary' THEN 'primary-upstream'
      WHEN 'backup' THEN 'backup-upstream'
      ELSE upstream_id END`);
    legacy.exec('DELETE FROM schema_migrations WHERE id = 17');
    legacy.close();

    handle = openDatabase(path);
    expect(new ProfileRepository(handle).get(created.id)).toMatchObject({
      proxyId: 'primary', proxyUpstreamId: 'primary-upstream',
      backupProxyId: 'backup', backupProxyUpstreamId: 'backup-upstream',
    });
    expect(handle.db.prepare('SELECT id, upstream_id FROM proxies ORDER BY id').all()).toEqual([
      { id: 'backup', upstream_id: null },
      { id: 'backup-upstream', upstream_id: null },
      { id: 'primary', upstream_id: null },
      { id: 'primary-upstream', upstream_id: null },
    ]);
  });
});
