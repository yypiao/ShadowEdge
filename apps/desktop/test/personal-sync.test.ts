import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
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
