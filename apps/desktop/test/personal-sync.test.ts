import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ShadowEdgeError } from '@shadowedge/core';
import { EnvelopeCrypto, generateDeviceKeyPair, generateWorkspaceKey, unwrapWorkspaceKeyForDevice, wrapWorkspaceKeyForDevice } from '@shadowedge/crypto';
import type {
  AuthSessionInfo, ConfigurationBinding, ConfigurationResourcePayload, ProfileGroup,
  SyncDeviceState, SyncObjectInput,
} from '@shadowedge/core';
import { sealSyncObject } from '@shadowedge/sync';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { PersonalSyncService } from '../src/main/services/personal-sync.js';
import type { AuthClient } from '../src/main/services/auth-client.js';
import type { ConfigurationTransfer } from '../src/main/services/configuration-transfer.js';
import type { WorkspaceKeys } from '../src/main/services/workspace-keys.js';

const now = new Date().toISOString();
const group = (name: string): ProfileGroup => ({
  id: randomUUID(), orgId: randomUUID(), name, createdAt: now, updatedAt: now,
});
const payload = (value: ProfileGroup): ConfigurationResourcePayload => ({
  resourceType: 'profile-group', resourceId: value.id, value,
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
});
