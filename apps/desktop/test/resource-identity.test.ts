import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { normalizeProxyIds } from '../src/main/services/resource-identity.js';

const KEK = '00'.repeat(32);

describe('资源 UUID 身份', () => {
  let db: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let proxies: ProxyRepository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    profiles = new ProfileRepository(db);
    proxies = new ProxyRepository(db, new EnvelopeCrypto(KEK));
  });
  afterEach(() => db.close());

  it('迁移历史代理 ID，并同步环境引用、旧云端删除基线和未完成快照', () => {
    const profileId = randomUUID();
    const now = new Date().toISOString();
    for (const [id, label] of [['t1', 'one'], ['manual-1.2.3.4-8080', 'two']] as const) {
      proxies.upsert({ id, orgId: 'local', label, protocol: 'http', host: '1.2.3.4', port: 8080, tags: [] });
    }
    const profile: BrowserProfile = {
      id: profileId, orgId: 'local', name: 'uuid-refs', kernel: 'chromium-patched',
      fingerprint: generateFingerprint({ seed: profileId }), ownerId: 'local-user', sharedWith: [],
      storage: { userDataDir: `profiles/${profileId}` }, startupUrls: [], status: 'idle',
      proxyId: 't1', proxyUpstreamId: 'manual-1.2.3.4-8080',
      proxyUpstreamIds: ['manual-1.2.3.4-8080'],
      backupProxyId: 'manual-1.2.3.4-8080', backupProxyUpstreamIds: ['t1'],
      createdAt: now, updatedAt: now,
    };
    profiles.save(profile);
    db.db.prepare(`INSERT INTO sync_resource_state
      (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at)
      VALUES ('proxy','t1',4,'old-hash',NULL,0,?)`).run(now);
    db.db.prepare('INSERT INTO sync_conflicts (resource_type,resource_id,remote_object,detected_at) VALUES (?,?,?,?)')
      .run('proxy', 't1', '{}', now);
    db.db.prepare("INSERT INTO meta (key,value) VALUES ('personal_sync_staging','{}')").run();
    db.db.prepare("INSERT INTO meta (key,value) VALUES ('personal_sync_idempotency','idempotency')").run();

    const mappings = normalizeProxyIds(db);
    expect(mappings.size).toBe(2);
    const first = mappings.get('t1')!;
    const second = mappings.get('manual-1.2.3.4-8080')!;
    expect(first).toMatch(UUID_PATTERN);
    expect(second).toMatch(UUID_PATTERN);
    expect(proxies.get('t1')).toBeUndefined();
    expect(proxies.get(first)).toMatchObject({ label: 'one' });

    const updated = profiles.get(profileId)!;
    expect(updated.proxyId).toBe(first);
    expect(updated.proxyUpstreamId).toBe(second);
    expect(updated.proxyUpstreamIds).toEqual([second]);
    expect(updated.backupProxyId).toBe(second);
    expect(updated.backupProxyUpstreamIds).toEqual([first]);

    const oldState = db.db.prepare(
      "SELECT revision FROM sync_resource_state WHERE resource_type='proxy' AND resource_id='t1'",
    ).get() as { revision: number } | undefined;
    expect(oldState?.revision).toBe(4);
    expect(db.db.prepare("SELECT COUNT(*) AS count FROM sync_conflicts").get()).toMatchObject({ count: 0 });
    expect(db.db.prepare("SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'personal_sync_%staging%'").get())
      .toMatchObject({ count: 0 });

    expect(normalizeProxyIds(db).size).toBe(0);
    expect(profiles.get(profileId)?.proxyId).toBe(first);
  });
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
