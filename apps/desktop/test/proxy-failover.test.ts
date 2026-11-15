import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConsoleLogger, LOCAL_BACKUP_PROXY_ID, type ProxyCredential } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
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
  const healthChecks: Array<{ proxyId: string; forceRefresh?: boolean }> = [];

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
      probeProxyHealth: async (proxyId, forceRefresh) => {
        healthChecks.push({ proxyId, forceRefresh });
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

  it('主备配置落库，密码仅按单条 IPC 解密，删除仍被引用的代理会失败', async () => {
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

    await expect(handlers['proxy:delete']('primary')).rejects.toMatchObject({ code: 'E_PROXY_IN_USE' });
    await expect(handlers['proxy:delete']('backup')).rejects.toMatchObject({ code: 'E_PROXY_IN_USE' });

    const cleared = await handlers['profile:update']({
      id: created.id, patch: { backupProxyId: undefined },
    });
    expect(cleared.backupProxyId).toBeUndefined();
    expect(cleared.proxyFailover).toBeUndefined();
    await handlers['proxy:delete']('backup');
    expect(proxies.get('backup')).toBeUndefined();
    await handlers['proxy:upsert']({ ...proxy('primary'), password: '', secretRef: 'vault:proxy-secret' });
    expect(await handlers['proxy:revealSecret']('primary')).toBeUndefined();
  });

  it('拒绝主备相同、只有备用以及循环代理链', async () => {
    await handlers['proxy:upsert'](proxy('primary'));
    await handlers['proxy:upsert'](proxy('backup'));
    await expect(handlers['profile:create']({
      name: 'same', proxyId: 'primary', backupProxyId: 'primary',
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    await expect(handlers['profile:create']({
      name: 'backup-only', backupProxyId: 'backup',
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });

    await handlers['proxy:upsert'](proxy('chain-b', 'primary'));
    await expect(handlers['proxy:upsert'](proxy('primary', 'chain-b')))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    await expect(handlers['proxy:upsert']({ ...proxy('bad'), port: 0 }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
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
    await expect(handlers['proxy:delete']('primary')).rejects.toMatchObject({ code: 'E_PROXY_IN_USE' });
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
});
