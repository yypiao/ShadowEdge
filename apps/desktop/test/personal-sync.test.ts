import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShadowEdgeError } from '@shadowedge/core';
import { EnvelopeCrypto, generateDeviceKeyPair, generateWorkspaceKey, unwrapWorkspaceKeyForDevice, wrapWorkspaceKeyForDevice } from '@shadowedge/crypto';
import { generateFingerprint } from '@shadowedge/fingerprint';
import type {
  AuthSessionInfo, BrowserProfile, ConfigurationBinding, ConfigurationResourcePayload, ProfileGroup,
  SyncDeviceState, SyncObjectInput,
} from '@shadowedge/core';
import { sealSyncObject } from '@shadowedge/sync';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { PersonalSyncService } from '../src/main/services/personal-sync.js';
import { SYNC_REQUEST_RETRIES, type AuthClient } from '../src/main/services/auth-client.js';
import type { ConfigurationTransfer } from '../src/main/services/configuration-transfer.js';
import type { WorkspaceKeys } from '../src/main/services/workspace-keys.js';

const now = new Date().toISOString();
const group = (name: string): ProfileGroup => ({
  id: randomUUID(), orgId: randomUUID(), name, createdAt: now, updatedAt: now,
});
const payload = (value: ProfileGroup): ConfigurationResourcePayload => ({
  resourceType: 'profile-group', resourceId: value.id, value,
});
const profileValue = (id: string, name: string): BrowserProfile => ({
  id, orgId: 'org-test', name, tags: [], kernel: 'chromium-patched',
  fingerprint: generateFingerprint({ seed: id }),
  ownerId: 'owner-test', sharedWith: [],
  storage: { userDataDir: `profiles/${id}` },
  startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
});

describe('账号中心同步', () => {
  let db: ShadowEdgeDb | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  it('首次登录合并不同资源，同一资源以云端版本为准并保留本地独有项', async () => {
    db = openDatabase(':memory:');
    const workspaceKey = generateWorkspaceKey();
    const crypto = new EnvelopeCrypto(workspaceKey);
    const workspaceId = randomUUID();
    const localWorkspaceId = randomUUID();
    const device = generateDeviceKeyPair();
    const remoteOnly = group('云端独有');
    const remoteConflict = group('云端修改');
    const localConflict = { ...remoteConflict, name: '本地修改' };
    const localOnly = group('本地独有');
    let resources = [payload(localConflict), payload(localOnly)];
    let hasKey = false;
    let pushed: SyncObjectInput[] = [];
    const cloudObjects = [
      sealSyncObject(crypto, workspaceId, 'profile-group', remoteOnly.id, 1, remoteOnly),
      sealSyncObject(crypto, workspaceId, 'profile-group', remoteConflict.id, 1, remoteConflict),
    ].map((object, index) => ({ ...object, changeSeq: index + 1 }));
    const session: AuthSessionInfo = {
      user: { id: randomUUID(), email: 'test@example.com', displayName: 'Test', status: 'active', createdAt: now, updatedAt: now },
      workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
      deviceId: randomUUID(), accessExpiresAt: now,
    };
    const binding: ConfigurationBinding = {
      id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
      deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
      manifestHash: '0'.repeat(64), resourceCounts: { profiles: 0, proxies: 0, profileGroups: 2, rpaWorkflows: 0 },
      status: 'bound', createdAt: now, confirmedAt: now,
    };
    const accountState: SyncDeviceState = { keyStatus: 'not-initialized', latestChangeSeq: 2 };
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return accountState as T;
        if (path === '/v1/personal-sync/devices/current') return {
          keyStatus: 'ready', latestChangeSeq: 2,
          wrappedWorkspaceKey: wrapWorkspaceKeyForDevice(workspaceKey, device.publicKey),
        } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) return {
          objects: cloudObjects, nextChangeSeq: 2, hasMore: false,
        } as T;
        if (path === '/v1/personal-sync/bindings') return binding as T;
        if (path.endsWith('/confirm')) return binding as T;
        if (path === '/v1/personal-sync/changes' && options.method === 'POST') {
          const body = options.body as { objects: SyncObjectInput[] };
          pushed = body.objects;
          return { latestChangeSeq: 3 } as T;
        }
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = {
      hasWorkspaceKey: () => hasKey,
      registrationForExisting: () => ({ publicKey: JSON.stringify(device.publicKey) }),
      acceptDeviceWrappedKey: (_id: string, wrapped: string) => {
        expect(unwrapWorkspaceKeyForDevice(wrapped, device.privateKey)).toBe(workspaceKey);
        hasKey = true;
      },
      crypto: () => crypto,
    } as WorkspaceKeys;
    const transfer = {
      list: () => resources,
      counts: () => ({ profiles: 0, proxies: 0, profileGroups: resources.length, rpaWorkflows: 0 }),
      apply: (incoming: ConfigurationResourcePayload[], deletions: Array<{ resourceType: string; resourceId: string }>) => {
        const deleted = new Set(deletions.map((item) => `${item.resourceType}:${item.resourceId}`));
        const merged = new Map(resources.filter((item) => !deleted.has(`${item.resourceType}:${item.resourceId}`))
          .map((item) => [`${item.resourceType}:${item.resourceId}`, item]));
        for (const item of incoming) merged.set(`${item.resourceType}:${item.resourceId}`, item);
        resources = [...merged.values()];
      },
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId, activeProfileIds: async () => [],
    });

    const result = await service.syncAfterLogin();

    expect(result).toMatchObject({ connection: 'ready', pulled: 2, pushed: 1, conflicts: 0 });
    expect(resources.map((item) => item.resourceId)).toEqual(expect.arrayContaining([remoteOnly.id, localOnly.id, localConflict.id]));
    expect(resources.find((item) => item.resourceId === localConflict.id)?.value).toMatchObject({ name: '云端修改' });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.resourceId).toBe(localOnly.id);
    expect((await service.getStatus()).keyStatus).toBe('ready');
  });

  it('增量同步时云端新版本覆盖本地修改，并清除旧冲突状态', async () => {
    db = openDatabase(':memory:');
    const workspaceId = randomUUID();
    const localWorkspaceId = randomUUID();
    const workspaceKey = generateWorkspaceKey();
    const crypto = new EnvelopeCrypto(workspaceKey);
    const session: AuthSessionInfo = {
      user: { id: randomUUID(), email: 'test@example.com', displayName: 'Test', status: 'active', createdAt: now, updatedAt: now },
      workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
      deviceId: randomUUID(), accessExpiresAt: now,
    };
    const resource = group('本地未上传修改');
    let resources = [payload(resource)];
    const remote = { ...resource, name: '云端最新版本', updatedAt: now };
    const cloudObject = {
      ...sealSyncObject(crypto, workspaceId, 'profile-group', resource.id, 2, remote),
      changeSeq: 2,
    };
    const binding: ConfigurationBinding = {
      id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
      deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
      manifestHash: '0'.repeat(64), resourceCounts: { profiles: 0, proxies: 0, profileGroups: 1, rpaWorkflows: 0 },
      status: 'bound', createdAt: now, confirmedAt: now,
    };
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_change_seq', '2');
    db.db.prepare(`INSERT INTO sync_resource_state
      (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run('profile-group', resource.id, 1, 'a'.repeat(64), null, 0, now);
    db.db.prepare('INSERT INTO sync_conflicts (resource_type,resource_id,remote_object,detected_at) VALUES (?,?,?,?)')
      .run('profile-group', resource.id, JSON.stringify(cloudObject), now);

    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return { keyStatus: 'ready', latestChangeSeq: 2 } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) {
          return { objects: [cloudObject], nextChangeSeq: 2, hasMore: false } as T;
        }
        if (path === '/v1/personal-sync/changes' && options.method === 'POST') {
          throw new Error('云端已覆盖本地，不应再上传旧本地版本');
        }
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = {
      hasWorkspaceKey: () => true,
      crypto: () => crypto,
    } as WorkspaceKeys;
    const transfer = {
      list: () => resources,
      counts: () => ({ profiles: 0, proxies: 0, profileGroups: resources.length, rpaWorkflows: 0 }),
      apply: (incoming: ConfigurationResourcePayload[]) => {
        const merged = new Map(resources.map((item) => [`${item.resourceType}:${item.resourceId}`, item]));
        for (const item of incoming) merged.set(`${item.resourceType}:${item.resourceId}`, item);
        resources = [...merged.values()];
      },
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId, activeProfileIds: async () => [],
    });

    await expect(service.syncNow()).resolves.toMatchObject({
      connection: 'ready', pulled: 1, pushed: 0, conflicts: 0,
    });
    expect(resources[0]?.value).toMatchObject({ name: '云端最新版本' });
    expect(await service.getStatus()).toMatchObject({ conflictCount: 0, pendingResources: 0 });
  });

  it('运行中的环境不阻塞其他环境与分组等云端更新', async () => {
    db = openDatabase(':memory:');
    const workspaceId = randomUUID();
    const localWorkspaceId = randomUUID();
    const workspaceKey = generateWorkspaceKey();
    const crypto = new EnvelopeCrypto(workspaceKey);
    const session: AuthSessionInfo = {
      user: { id: randomUUID(), email: 'test@example.com', displayName: 'Test', status: 'active', createdAt: now, updatedAt: now },
      workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
      deviceId: randomUUID(), accessExpiresAt: now,
    };
    const runningProfileId = randomUUID();
    const otherProfileId = randomUUID();
    const otherGroup = group('云端新分组');
    const cloudObjects = [
      { ...sealSyncObject(crypto, workspaceId, 'profile', otherProfileId, 2, profileValue(otherProfileId, '云端新环境')), changeSeq: 2 },
      { ...sealSyncObject(crypto, workspaceId, 'profile-group', otherGroup.id, 2, otherGroup), changeSeq: 3 },
    ];
    const binding: ConfigurationBinding = {
      id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
      deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
      manifestHash: '0'.repeat(64), resourceCounts: { profiles: 1, proxies: 0, profileGroups: 0, rpaWorkflows: 0 },
      status: 'bound', createdAt: now, confirmedAt: now,
    };
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_change_seq', '1');
    for (const [type, id] of [['profile', otherProfileId], ['profile-group', otherGroup.id]] as const) {
      db.db.prepare(`INSERT INTO sync_resource_state
        (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(type, id, 1, 'a'.repeat(64), null, 0, now);
    }
    const applied: string[] = [];
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return { keyStatus: 'ready', latestChangeSeq: 1 } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) {
          return { objects: cloudObjects, nextChangeSeq: 3, hasMore: false } as T;
        }
        if (path === '/v1/personal-sync/changes' && options.method === 'POST') return { latestChangeSeq: 3 } as T;
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = { hasWorkspaceKey: () => true, crypto: () => crypto } as WorkspaceKeys;
    const transfer = {
      list: () => [],
      counts: () => ({ profiles: 0, proxies: 0, profileGroups: 0, rpaWorkflows: 0 }),
      apply: (incoming: ConfigurationResourcePayload[]) => {
        for (const item of incoming) applied.push(`${item.resourceType}:${item.resourceId}`);
      },
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId,
      activeProfileIds: async () => [runningProfileId],
    });

    const result = await service.syncNow();
    expect(result.pulled).toBe(2);
    expect(applied).toContain(`profile:${otherProfileId}`);
    expect(applied).toContain(`profile-group:${otherGroup.id}`);
    expect((await service.getStatus()).lastError).toBeUndefined();
  });

  it('云端更新涉及运行中环境自身时只暂缓该环境，其余先应用并给出定向提示', async () => {
    db = openDatabase(':memory:');
    const workspaceId = randomUUID();
    const localWorkspaceId = randomUUID();
    const workspaceKey = generateWorkspaceKey();
    const crypto = new EnvelopeCrypto(workspaceKey);
    const session: AuthSessionInfo = {
      user: { id: randomUUID(), email: 'test@example.com', displayName: 'Test', status: 'active', createdAt: now, updatedAt: now },
      workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
      deviceId: randomUUID(), accessExpiresAt: now,
    };
    const runningProfileId = randomUUID();
    const localProfileResource: ConfigurationResourcePayload = {
      resourceType: 'profile', resourceId: runningProfileId, value: profileValue(runningProfileId, '运行中的环境'),
    };
    const otherGroup = group('云端新分组');
    const cloudObjects = [
      { ...sealSyncObject(crypto, workspaceId, 'profile', runningProfileId, 2, profileValue(runningProfileId, '云端改名')), changeSeq: 2 },
      { ...sealSyncObject(crypto, workspaceId, 'profile-group', otherGroup.id, 2, otherGroup), changeSeq: 3 },
    ];
    const binding: ConfigurationBinding = {
      id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
      deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
      manifestHash: '0'.repeat(64), resourceCounts: { profiles: 1, proxies: 0, profileGroups: 0, rpaWorkflows: 0 },
      status: 'bound', createdAt: now, confirmedAt: now,
    };
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_change_seq', '1');
    for (const [type, id] of [['profile', runningProfileId], ['profile-group', otherGroup.id]] as const) {
      db.db.prepare(`INSERT INTO sync_resource_state
        (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(type, id, 1, 'a'.repeat(64), null, 0, now);
    }
    let activeIds: string[] = [runningProfileId];
    const applied: string[] = [];
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return { keyStatus: 'ready', latestChangeSeq: 1 } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) {
          return { objects: cloudObjects, nextChangeSeq: 3, hasMore: false } as T;
        }
        if (path === '/v1/personal-sync/changes' && options.method === 'POST') return { latestChangeSeq: 3 } as T;
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = { hasWorkspaceKey: () => true, crypto: () => crypto } as WorkspaceKeys;
    const transfer = {
      list: () => [localProfileResource],
      counts: () => ({ profiles: 1, proxies: 0, profileGroups: 0, rpaWorkflows: 0 }),
      apply: (incoming: ConfigurationResourcePayload[]) => {
        for (const item of incoming) applied.push(`${item.resourceType}:${item.resourceId}`);
      },
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId,
      activeProfileIds: async () => activeIds,
    });

    await expect(service.syncNow()).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
      message: expect.stringContaining('运行中的环境'),
    });
    expect(applied).toEqual([`profile-group:${otherGroup.id}`]);
    expect(db.db.prepare("SELECT value FROM meta WHERE key='personal_sync_change_seq'").get())
      .toMatchObject({ value: '1' });
    expect(db.db.prepare('SELECT revision FROM sync_resource_state WHERE resource_type=? AND resource_id=?')
      .get('profile', runningProfileId)).toMatchObject({ revision: 1 });
    expect((await service.getStatus()).lastErrorKind).toBe('action');

    activeIds = [];
    await expect(service.syncNow()).resolves.toMatchObject({ pulled: 1 });
    expect(applied).toContain(`profile:${runningProfileId}`);
    expect((await service.getStatus()).lastError).toBeUndefined();
  });

  it('云端删除运行中环境时暂缓该删除，其余先应用，停环境后再同步完成删除', async () => {
    db = openDatabase(':memory:');
    const workspaceId = randomUUID();
    const localWorkspaceId = randomUUID();
    const workspaceKey = generateWorkspaceKey();
    const crypto = new EnvelopeCrypto(workspaceKey);
    const session: AuthSessionInfo = {
      user: { id: randomUUID(), email: 'test@example.com', displayName: 'Test', status: 'active', createdAt: now, updatedAt: now },
      workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
      deviceId: randomUUID(), accessExpiresAt: now,
    };
    const runningProfileId = randomUUID();
    const localProfileResource: ConfigurationResourcePayload = {
      resourceType: 'profile', resourceId: runningProfileId, value: profileValue(runningProfileId, '待删除的运行环境'),
    };
    const otherGroup = group('云端新分组');
    const cloudObjects = [
      { ...sealSyncObject(crypto, workspaceId, 'profile', runningProfileId, 2, null, true), changeSeq: 2 },
      { ...sealSyncObject(crypto, workspaceId, 'profile-group', otherGroup.id, 2, otherGroup), changeSeq: 3 },
    ];
    const binding: ConfigurationBinding = {
      id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
      deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
      manifestHash: '0'.repeat(64), resourceCounts: { profiles: 1, proxies: 0, profileGroups: 0, rpaWorkflows: 0 },
      status: 'bound', createdAt: now, confirmedAt: now,
    };
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_change_seq', '1');
    for (const [type, id] of [['profile', runningProfileId], ['profile-group', otherGroup.id]] as const) {
      db.db.prepare(`INSERT INTO sync_resource_state
        (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(type, id, 1, 'a'.repeat(64), null, 0, now);
    }
    let activeIds: string[] = [runningProfileId];
    const applied: string[] = [];
    const removed: string[] = [];
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return { keyStatus: 'ready', latestChangeSeq: 1 } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) {
          return { objects: cloudObjects, nextChangeSeq: 3, hasMore: false } as T;
        }
        if (path === '/v1/personal-sync/changes' && options.method === 'POST') return { latestChangeSeq: 3 } as T;
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = { hasWorkspaceKey: () => true, crypto: () => crypto } as WorkspaceKeys;
    const transfer = {
      list: () => [localProfileResource],
      counts: () => ({ profiles: 1, proxies: 0, profileGroups: 0, rpaWorkflows: 0 }),
      apply: (incoming: ConfigurationResourcePayload[], deletions: Array<{ resourceType: string; resourceId: string }> = []) => {
        for (const item of incoming) applied.push(`${item.resourceType}:${item.resourceId}`);
        for (const item of deletions) removed.push(`${item.resourceType}:${item.resourceId}`);
      },
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId,
      activeProfileIds: async () => activeIds,
    });

    await expect(service.syncNow()).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
      message: expect.stringContaining('待删除的运行环境'),
    });
    expect(applied).toEqual([`profile-group:${otherGroup.id}`]);
    expect(removed).toEqual([]);
    expect(db.db.prepare("SELECT value FROM meta WHERE key='personal_sync_change_seq'").get())
      .toMatchObject({ value: '1' });
    expect(db.db.prepare('SELECT revision FROM sync_resource_state WHERE resource_type=? AND resource_id=?')
      .get('profile', runningProfileId)).toMatchObject({ revision: 1 });

    activeIds = [];
    await expect(service.syncNow()).resolves.toMatchObject({ pulled: 1 });
    expect(removed).toContain(`profile:${runningProfileId}`);
    expect((await service.getStatus()).lastError).toBeUndefined();
  });

  it('设备授权不包含明文工作区密钥，其他设备无法解开', () => {
    const device = generateDeviceKeyPair();
    const other = generateDeviceKeyPair();
    const workspaceKey = generateWorkspaceKey();
    const wrapped = wrapWorkspaceKeyForDevice(workspaceKey, device.publicKey);
    expect(wrapped).not.toContain(workspaceKey);
    expect(unwrapWorkspaceKeyForDevice(wrapped, device.privateKey)).toBe(workspaceKey);
    expect(() => unwrapWorkspaceKeyForDevice(wrapped, other.privateKey)).toThrow();
  });

  it('账号模式自动登记设备，并在授权成功后清除错误状态', async () => {
    db = openDatabase(':memory:');
    const workspaceId = randomUUID();
    const localWorkspaceId = randomUUID();
    const workspaceKey = generateWorkspaceKey();
    const device = generateDeviceKeyPair();
    const session: AuthSessionInfo = {
      user: { id: randomUUID(), email: 'test@example.com', displayName: 'Test', status: 'active', createdAt: now, updatedAt: now },
      workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
      deviceId: randomUUID(), accessExpiresAt: now,
    };
    const binding: ConfigurationBinding = {
      id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
      deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
      manifestHash: '0'.repeat(64), resourceCounts: { profiles: 0, proxies: 0, profileGroups: 0, rpaWorkflows: 0 },
      status: 'bound', createdAt: now, confirmedAt: now,
    };
    db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));

    let hasKey = false;
    let rejectNextRegistration = true;
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') {
          return { keyStatus: 'not-initialized', latestChangeSeq: 0 } as T;
        }
        if (path === '/v1/personal-sync/devices/current') {
          if (rejectNextRegistration) {
            rejectNextRegistration = false;
            throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '设备暂时未获授权');
          }
          return {
            keyStatus: 'ready', latestChangeSeq: 0,
            wrappedWorkspaceKey: wrapWorkspaceKeyForDevice(workspaceKey, device.publicKey),
          } as T;
        }
        if (path === '/v1/personal-sync/changes' && !options.method) {
          return { objects: [], nextChangeSeq: 0, hasMore: false } as T;
        }
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = {
      hasWorkspaceKey: () => hasKey,
      registrationForExisting: () => ({ publicKey: JSON.stringify(device.publicKey) }),
      acceptDeviceWrappedKey: (_id: string, wrapped: string) => {
        expect(unwrapWorkspaceKeyForDevice(wrapped, device.privateKey)).toBe(workspaceKey);
        hasKey = true;
      },
      crypto: () => new EnvelopeCrypto(workspaceKey),
    } as WorkspaceKeys;
    const transfer = {
      list: () => [],
      counts: () => ({ profiles: 0, proxies: 0, profileGroups: 0, rpaWorkflows: 0 }),
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId, activeProfileIds: async () => [],
    });

    await expect(service.syncNow()).rejects.toMatchObject({ code: 'E_SYNC_KEY_REQUIRED' });
    expect(await service.getStatus()).toMatchObject({ connection: 'error', lastErrorKind: 'action' });

    await expect(service.syncNow()).resolves.toMatchObject({ connection: 'ready' });
    const recovered = await service.getStatus();
    expect(recovered.connection).toBe('ready');
    expect(recovered.keyStatus).toBe('ready');
    expect(recovered.lastError).toBeUndefined();
  });

  it('同步服务发出的每个鉴权请求都显式携带网络重试次数', async () => {
    db = openDatabase(':memory:');
    const session = testSession();
    const retryOptions: number[] = [];
    const auth = {
      getSession: () => session,
      authorized: async <T>(_path: string, options: { retries?: number } = {}): Promise<T> => {
        retryOptions.push(options.retries ?? -1);
        throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '模拟网络丢包');
      },
    } as AuthClient;
    const service = new PersonalSyncService({
      auth,
      keys: {} as WorkspaceKeys,
      transfer: {} as ConfigurationTransfer,
      db,
      localWorkspaceId: randomUUID(),
      activeProfileIds: async () => [],
    });

    await expect(service.syncNow()).rejects.toMatchObject({ code: 'E_AUTH_SERVICE_UNAVAILABLE' });
    expect(retryOptions.length).toBeGreaterThan(0);
    expect(retryOptions.every((value) => value === SYNC_REQUEST_RETRIES)).toBe(true);
  });
});


describe('自动同步调度与全量对账', () => {
  let db: ShadowEdgeDb | undefined;
  afterEach(() => {
    vi.useRealTimers();
    db?.close();
    db = undefined;
  });

  it('合并连续修改，并按一小时周期执行全量同步', async () => {
    vi.useFakeTimers();
    db = openDatabase(':memory:');
    const session = testSession();
    const service = schedulerService(db, session);
    const sync = vi.spyOn(service, 'syncNow').mockResolvedValue({
      connection: 'ready', pushed: 0, pulled: 0, conflicts: 0,
      latestChangeSeq: 0, syncedAt: now,
    });

    service.notifyLocalChange();
    service.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(999);
    expect(sync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenLastCalledWith({ full: false });

    service.startAutoSync();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith({ full: true });
    service.stopAutoSync();
  });

  it('自动同步失败后退避重试，成功后停止本轮重试', async () => {
    vi.useFakeTimers();
    db = openDatabase(':memory:');
    const session = testSession();
    const service = schedulerService(db, session, 100);
    const sync = vi.spyOn(service, 'syncNow')
      .mockRejectedValueOnce(new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', 'offline', { retryable: true }))
      .mockResolvedValueOnce({
        connection: 'ready', pushed: 0, pulled: 0, conflicts: 0,
        latestChangeSeq: 0, syncedAt: now,
      });

    service.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(2);
    service.stopAutoSync();
  });

  it('全量同步从变更序列 0 重放，增量同步仍使用本地游标', async () => {
    db = openDatabase(':memory:');
    const { session, localWorkspaceId } = boundServiceDb(db);
    db.db.prepare("INSERT INTO meta (key,value) VALUES ('personal_sync_change_seq','9')")
      .run();
    const afterValues: string[] = [];
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string; query?: Record<string, string> } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return { keyStatus: 'ready', latestChangeSeq: 9 } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) {
          afterValues.push(options.query?.after ?? '');
          return { objects: [], nextChangeSeq: 9, hasMore: false } as T;
        }
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = { hasWorkspaceKey: () => true } as WorkspaceKeys;
    const transfer = {
      list: () => [], counts: () => ({ profiles: 0, proxies: 0, profileGroups: 0, rpaWorkflows: 0 }),
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId, activeProfileIds: async () => [],
    });

    await service.syncNow({ full: true });
    await service.syncNow();
    expect(afterValues).toEqual(['0', '9']);
  });

  it('推送期间发生的新修改不会被旧响应覆盖为已同步', async () => {
    db = openDatabase(':memory:');
    const { session, localWorkspaceId } = boundServiceDb(db);
    const workspaceKey = generateWorkspaceKey();
    const crypto = new EnvelopeCrypto(workspaceKey);
    const resource = group('推送前');
    let resources = [payload(resource)];
    let releasePush: (() => void) | undefined;
    let markPushStarted: (() => void) | undefined;
    const pushStarted = new Promise<void>((resolve) => { markPushStarted = resolve; });
    const pushGate = new Promise<void>((resolve) => { releasePush = resolve; });
    const pushedBodies: SyncObjectInput[][] = [];
    let sequence = 0;
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return { keyStatus: 'ready', latestChangeSeq: sequence } as T;
        if (path === '/v1/personal-sync/changes' && !options.method) {
          return { objects: [], nextChangeSeq: sequence, hasMore: false } as T;
        }
        if (path === '/v1/personal-sync/changes' && options.method === 'POST') {
          pushedBodies.push((options.body as { objects: SyncObjectInput[] }).objects);
          if (pushedBodies.length === 1) {
            markPushStarted?.();
            await pushGate;
          }
          sequence += 1;
          return { latestChangeSeq: sequence } as T;
        }
        throw new Error(`未预期的请求：${options.method ?? 'GET'} ${path}`);
      },
    } as AuthClient;
    const keys = { hasWorkspaceKey: () => true, crypto: () => crypto } as WorkspaceKeys;
    const transfer = {
      list: () => resources,
      counts: () => ({ profiles: 0, proxies: 0, profileGroups: resources.length, rpaWorkflows: 0 }),
      apply: () => undefined,
    } as ConfigurationTransfer;
    const service = new PersonalSyncService({
      auth, keys, transfer, db, localWorkspaceId, activeProfileIds: async () => [],
    });

    const first = service.syncNow();
    await pushStarted;
    resources = [payload({ ...resource, name: '推送期间的新修改' })];
    releasePush?.();
    await expect(first).resolves.toMatchObject({ pushed: 1 });
    expect((await service.getStatus()).pendingResources).toBe(1);

    await expect(service.syncNow()).resolves.toMatchObject({ pushed: 1 });
    expect(pushedBodies).toHaveLength(2);
    expect(pushedBodies[1]?.[0]).toMatchObject({ resourceId: resource.id, revision: 2 });
    expect((await service.getStatus()).pendingResources).toBe(0);
  });
});

function testSession(): AuthSessionInfo {
  const workspaceId = randomUUID();
  return {
    user: { id: randomUUID(), email: 'auto@example.com', displayName: 'Auto', status: 'active', createdAt: now, updatedAt: now },
    workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
    deviceId: randomUUID(), accessExpiresAt: now,
  };
}

function schedulerService(db: ShadowEdgeDb, session: AuthSessionInfo, retryBaseDelayMs = 10): PersonalSyncService {
  const localWorkspaceId = randomUUID();
  const auth = { getSession: () => session } as AuthClient;
  const keys = {} as WorkspaceKeys;
  const transfer = {
    list: () => [], counts: () => ({ profiles: 0, proxies: 0, profileGroups: 0, rpaWorkflows: 0 }),
  } as ConfigurationTransfer;
  return new PersonalSyncService({
    auth, keys, transfer, db, localWorkspaceId, activeProfileIds: async () => [],
  }, { changeDebounceMs: 1_000, retryBaseDelayMs, retryMaxDelayMs: 1_000, fullSyncIntervalMs: 60 * 60_000 });
}

function boundServiceDb(db: ShadowEdgeDb): { session: AuthSessionInfo; localWorkspaceId: Uuid } {
  const session = testSession();
  const localWorkspaceId = randomUUID();
  const binding: ConfigurationBinding = {
    id: randomUUID(), userId: session.user.id, workspaceId: session.workspace.id, localWorkspaceId,
    deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
    manifestHash: '0'.repeat(64),
    resourceCounts: { profiles: 0, proxies: 0, profileGroups: 0, rpaWorkflows: 0 },
    status: 'bound', createdAt: now, confirmedAt: now,
  };
  db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));
  return { session, localWorkspaceId };
}
