import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { EnvelopeCrypto, generateDeviceKeyPair, generateWorkspaceKey, unwrapWorkspaceKeyForDevice, wrapWorkspaceKeyForDevice } from '@shadowedge/crypto';
import type {
  AuthSessionInfo, ConfigurationBinding, ConfigurationResourcePayload, ProfileGroup,
  SyncDeviceState, SyncObjectInput, SyncResourceType, Uuid,
} from '@shadowedge/core';
import { sealSyncObject } from '@shadowedge/sync';
import { getRow, openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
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

  it('首次登录自动合并不同资源，只有同项双向修改才冲突', async () => {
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
    const accountState: SyncDeviceState = { keyStatus: 'not-initialized', keyMode: 'account', latestChangeSeq: 2 };
    const auth = {
      getSession: () => session,
      authorized: async <T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> => {
        if (path === '/v1/personal-sync/state') return accountState as T;
        if (path === '/v1/personal-sync/devices/current') return {
          keyStatus: 'ready', keyMode: 'account', latestChangeSeq: 2,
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

    expect(result).toMatchObject({ connection: 'conflict', pulled: 1, pushed: 1, conflicts: 1 });
    expect(resources.map((item) => item.resourceId)).toEqual(expect.arrayContaining([remoteOnly.id, localOnly.id, localConflict.id]));
    expect(resources.find((item) => item.resourceId === localConflict.id)?.value).toMatchObject({ name: '本地修改' });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.resourceId).toBe(localOnly.id);
    expect((await service.getStatus()).keyStatus).toBe('ready');

    const conflicts = await service.listConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ resourceType: 'profile-group', resourceId: remoteConflict.id });
    expect(conflicts[0]?.local.name).toBe('本地修改');
    expect(conflicts[0]?.remote.name).toBe('云端修改');
  });

  it.each(['local', 'remote'] as const)('可显式选择 %s 版本并清除冲突', async (choice) => {
    const harness = createConflictHarness();
    db = harness.db;
    const conflict = (await harness.service.listConflicts())[0]!;
    expect(conflict.local).toMatchObject({ name: '本地修改', deleted: false });
    expect(conflict.remote).toMatchObject({ name: '云端修改', deleted: false });

    if (choice === 'remote') {
      harness.activeProfiles = [randomUUID()];
      await expect(harness.service.resolveConflict({
        resourceType: 'profile-group', resourceId: harness.group.id, choice,
      })).rejects.toMatchObject({ code: 'E_PROFILE_BUSY' });
      expect(await harness.service.listConflicts()).toHaveLength(1);
      harness.activeProfiles = [];
    }

    const result = await harness.service.resolveConflict({
      resourceType: 'profile-group', resourceId: harness.group.id, choice,
    });
    expect(result).toEqual({ remainingConflicts: 0, pendingResources: choice === 'local' ? 1 : 0 });
    const state = getRow<{ revision: number; content_hash: string; deleted: number }>(
      harness.db.db, 'SELECT revision,content_hash,deleted FROM sync_resource_state WHERE resource_id=?', harness.group.id,
    );
    expect(state?.revision).toBe(2);
    if (choice === 'local') {
      expect(state?.content_hash).toBe('previous-cloud-hash');
      expect(harness.resources[0]?.value).toMatchObject({ name: '本地修改' });
    } else {
      expect(harness.resources[0]?.value).toMatchObject({ name: '云端修改' });
      expect(state?.deleted).toBe(0);
    }
  });

  it('使用云端删除版本时删除本机配置并保留删除基线', async () => {
    const harness = createConflictHarness(true);
    db = harness.db;
    const result = await harness.service.resolveConflict({
      resourceType: 'profile-group', resourceId: harness.group.id, choice: 'remote',
    });
    expect(result).toEqual({ remainingConflicts: 0, pendingResources: 0 });
    expect(harness.resources).toHaveLength(0);
    expect(harness.deletions).toEqual([{
      resourceType: 'profile-group', resourceId: harness.group.id, locator: undefined,
    }]);
    expect(getRow<{ revision: number; deleted: number }>(
      harness.db.db, 'SELECT revision,deleted FROM sync_resource_state WHERE resource_id=?', harness.group.id,
    )).toMatchObject({ revision: 2, deleted: 1 });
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
});

function createConflictHarness(remoteDeleted = false) {
  const database = openDatabase(':memory:');
  const workspaceId = randomUUID();
  const localWorkspaceId = randomUUID();
  const groupId = randomUUID();
  const localGroup = { ...group('本地修改'), id: groupId };
  const remoteGroup = { ...group('云端修改'), id: groupId };
  const workspaceKey = generateWorkspaceKey();
  const crypto = new EnvelopeCrypto(workspaceKey);
  let resources: ConfigurationResourcePayload[] = [payload(localGroup)];
  const deletions: Array<{ resourceType: SyncResourceType; resourceId: string; locator?: string }> = [];
  const session: AuthSessionInfo = {
    user: { id: randomUUID(), email: 'conflict@example.com', displayName: 'Conflict', status: 'active', createdAt: now, updatedAt: now },
    workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
    deviceId: randomUUID(), accessExpiresAt: now,
  };
  const binding: ConfigurationBinding = {
    id: randomUUID(), userId: session.user.id, workspaceId, localWorkspaceId,
    deviceId: session.deviceId, idempotencyKey: randomUUID(), configSchemaVersion: 1,
    manifestHash: '0'.repeat(64), resourceCounts: { profiles: 0, proxies: 0, profileGroups: 1, rpaWorkflows: 0 },
    status: 'bound', createdAt: now, confirmedAt: now,
  };
  database.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('personal_sync_binding', JSON.stringify(binding));
  database.db.prepare(`INSERT INTO sync_resource_state
    (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run('profile-group', groupId, 1, 'previous-cloud-hash', null, 0, now);
  const remoteObject = sealSyncObject(crypto, workspaceId, 'profile-group', groupId, 2,
    remoteDeleted ? null : remoteGroup, remoteDeleted);
  database.db.prepare('INSERT INTO sync_conflicts (resource_type,resource_id,remote_object,detected_at) VALUES (?,?,?,?)')
    .run('profile-group', groupId, JSON.stringify(remoteObject), now);

  const auth = { getSession: () => session } as AuthClient;
  const keys = { crypto: () => crypto } as WorkspaceKeys;
  const transfer = {
    list: () => resources,
    counts: () => ({ profiles: 0, proxies: 0, profileGroups: resources.length, rpaWorkflows: 0 }),
    apply: (incoming: ConfigurationResourcePayload[], removed: typeof deletions) => {
      deletions.push(...removed);
      const removedIds = new Set(removed.map((item) => item.resourceId));
      const merged = new Map(resources.filter((item) => !removedIds.has(item.resourceId))
        .map((item) => [`${item.resourceType}:${item.resourceId}`, item]));
      for (const item of incoming) merged.set(`${item.resourceType}:${item.resourceId}`, item);
      resources = [...merged.values()];
    },
  } as ConfigurationTransfer;
  let activeProfiles: Uuid[] = [];
  const service = new PersonalSyncService({
    auth, keys, transfer, db: database, localWorkspaceId, activeProfileIds: async () => activeProfiles,
  });
  return {
    db: database, service, group: localGroup,
    get resources() { return resources; },
    get deletions() { return deletions; },
    get activeProfiles() { return activeProfiles; },
    set activeProfiles(value: Uuid[]) { activeProfiles = value; },
  };
}
