import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AuthSessionInfo,
  BrowserStorageState,
  ProfileStateSyncListResult,
  ProfileStateSyncObject,
  ProfileStateSyncPutResult,
} from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { deriveProfileStateKey, EnvelopeCrypto, generateWorkspaceKey } from '@shadowedge/crypto';
import { sealProfileStateSyncObject } from '@shadowedge/sync';
import type { AuthClient } from '../src/main/services/auth-client.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { ProfileStateSyncService } from '../src/main/services/profile-state-sync.js';
import type { WorkspaceKeys } from '../src/main/services/workspace-keys.js';

type AuthorizedOptions = { method?: string; body?: unknown; query?: Record<string, string> };
let db: ShadowEdgeDb | undefined;

class ProfileStateCloud {
  readonly objects: ProfileStateSyncObject[] = [];
  failAfterSave = false;
  pageSize = 50;
  beforePut?: (object: ProfileStateSyncObject) => void;

  async authorized<T>(path: string, options: AuthorizedOptions = {}): Promise<T> {
    if (path !== '/v1/personal-sync/profile-states') throw new Error(`未知路径：${path}`);
    if (options.method === 'PUT') {
      const object = options.body as ProfileStateSyncObject;
      this.beforePut?.(object);
      this.beforePut = undefined;
      const existing = this.objects.find((candidate) => sameCheckpoint(candidate, object));
      let result: ProfileStateSyncPutResult;
      if (existing) {
        if (existing.envelope.payloadHash !== object.envelope.payloadHash) {
          throw new ShadowEdgeError('E_SYNC_STATE_CONFLICT', '代际冲突');
        }
        result = { created: false };
      } else {
        this.objects.push(object);
        result = { created: true };
      }
      if (this.failAfterSave) {
        this.failAfterSave = false;
        throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '模拟响应丢失', {
          retryable: true,
        });
      }
      return result as T;
    }
    const profileId = options.query?.profileId;
    const matching = this.objects
      .filter((object) => object.descriptor.profileId === profileId)
      .sort(
        (left, right) =>
          right.descriptor.stateGeneration - left.descriptor.stateGeneration ||
          left.descriptor.deviceId.localeCompare(right.descriptor.deviceId),
      );
    const offset = Number(options.query?.cursor ?? 0);
    const objects = matching.slice(offset, offset + this.pageSize);
    const nextOffset = offset + objects.length;
    const result: ProfileStateSyncListResult = {
      objects,
      ...(nextOffset < matching.length ? { nextCursor: String(nextOffset) } : {}),
    };
    return result as T;
  }
}

describe('桌面登录态云同步传输', () => {
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('响应丢失后复用原代际，第二设备可分页拉取并解密完整状态', async () => {
    const harness = harnessFor('2026-12-03T02:00:00.000Z');
    const firstState = state('first-secret');
    harness.localStates.set(harness.profileId, firstState);
    harness.cloud.failAfterSave = true;

    await expect(harness.service.uploadCurrent(harness.profileId)).rejects.toMatchObject({
      code: 'E_AUTH_SERVICE_UNAVAILABLE',
    });
    expect(harness.cloud.objects).toHaveLength(1);
    const firstUpload = JSON.stringify(harness.cloud.objects[0]);
    expect(firstUpload).not.toContain('first-secret');
    expect(outboxCount(db)).toBe(1);

    // 模拟应用重启；即使当前状态已变化，恢复响应时仍重试原来的检查点。
    harness.localStates.set(harness.profileId, state('second-secret'));
    const restarted = harness.serviceFor(harness.deviceOne);
    const retried = await restarted.uploadCurrent(harness.profileId);
    expect(retried).toMatchObject({ created: false, descriptor: { stateGeneration: 1 } });
    expect(JSON.stringify(harness.cloud.objects[0])).toBe(firstUpload);
    expect(outboxCount(db)).toBe(0);

    const second = await restarted.uploadCurrent(harness.profileId, 'close');
    expect(second).toMatchObject({
      created: true,
      descriptor: { stateGeneration: 2, reason: 'close' },
    });
    harness.cloud.pageSize = 1;
    const secondDevice = harness.serviceFor(harness.deviceTwo);
    const listed = await secondDevice.list(harness.profileId);
    expect(listed.map((object) => object.descriptor.stateGeneration)).toEqual([2, 1]);
    expect((await secondDevice.download(harness.profileId, harness.deviceOne, 1)).state).toEqual(
      firstState,
    );
    expect((await secondDevice.download(harness.profileId, harness.deviceOne, 2)).state).toEqual(
      state('second-secret'),
    );

    harness.localStates.set(harness.profileId, state('second-device-secret'));
    const fromSecondDevice = await secondDevice.uploadCurrent(harness.profileId);
    expect(fromSecondDevice.descriptor).toMatchObject({
      deviceId: harness.deviceTwo,
      stateGeneration: 3,
    });
    expect(harness.cloud.objects).toHaveLength(3);
  });

  it('同设备同代际冲突保留原状态并改用新代际上传', async () => {
    const harness = harnessFor('2026-12-03T02:00:00.000Z');
    harness.localStates.set(harness.profileId, state('local-secret'));
    harness.cloud.beforePut = (object) => {
      const conflicting = sealProfileStateSyncObject(
        harness.crypto,
        {
          workspaceId: object.descriptor.workspaceId,
          profileId: object.descriptor.profileId,
          deviceId: object.descriptor.deviceId,
          stateGeneration: object.descriptor.stateGeneration,
          capturedAt: object.descriptor.capturedAt,
          reason: object.descriptor.reason,
        },
        state('other-secret'),
      );
      harness.cloud.objects.push(conflicting);
    };

    const uploaded = await harness.service.uploadCurrent(harness.profileId);
    expect(uploaded).toMatchObject({ created: true, descriptor: { stateGeneration: 2 } });
    expect(harness.cloud.objects.map((object) => object.descriptor.stateGeneration)).toEqual([
      1, 2,
    ]);
    expect((await harness.service.download(harness.profileId, harness.deviceOne, 2)).state).toEqual(
      state('local-secret'),
    );
    expect((await harness.service.download(harness.profileId, harness.deviceOne, 1)).state).toEqual(
      state('other-secret'),
    );
    expect(outboxCount(db)).toBe(0);
  });

  it('拒绝跨坐标列表、篡改密文、无效恢复地址和空状态上传', async () => {
    const harness = harnessFor('2026-12-03T02:00:00.000Z');
    await expect(harness.service.uploadCurrent(harness.profileId)).rejects.toMatchObject({
      code: 'E_STORAGE_STATE_NOT_FOUND',
    });

    const foreign = sealProfileStateSyncObject(
      harness.crypto,
      {
        workspaceId: harness.workspaceId,
        profileId: randomUUID(),
        deviceId: harness.deviceOne,
        stateGeneration: 1,
        capturedAt: '2026-12-03T02:00:00.000Z',
        reason: 'manual',
      },
      state('foreign'),
    );
    harness.cloud.objects.push(foreign);
    await expect(harness.service.list(harness.profileId)).resolves.toEqual([]);
    const wrongProfile = {
      ...foreign,
      descriptor: { ...foreign.descriptor, profileId: harness.profileId },
    };
    harness.cloud.objects.push(wrongProfile);
    await expect(harness.service.list(harness.profileId)).resolves.toHaveLength(1);
    wrongProfile.descriptor.workspaceId = randomUUID();
    await expect(harness.service.list(harness.profileId)).rejects.toMatchObject({
      code: 'E_SYNC_STATE_INVALID',
    });
    harness.cloud.objects.length = 0;

    const unsafe = sealProfileStateSyncObject(
      harness.crypto,
      {
        workspaceId: harness.workspaceId,
        profileId: harness.profileId,
        deviceId: harness.deviceOne,
        stateGeneration: 1,
        capturedAt: '2026-12-03T02:00:00.000Z',
        reason: 'manual',
      },
      { cookies: [], origins: [], openTabs: ['file:///etc/passwd'] },
    );
    harness.cloud.objects.push(unsafe);
    await expect(
      harness.service.download(harness.profileId, harness.deviceOne, 1),
    ).rejects.toMatchObject({
      code: 'E_SYNC_STATE_INVALID',
    });

    harness.localStates.set(harness.profileId, state('valid-secret'));
    await harness.service.uploadCurrent(harness.profileId);
    const valid = harness.cloud.objects.find((object) => object.descriptor.stateGeneration === 2);
    expect(valid).toBeDefined();
    valid!.envelope.ciphertext = 'Y2hhbmdlZA==';
    await expect(
      harness.service.download(harness.profileId, harness.deviceOne, 2),
    ).rejects.toMatchObject({
      code: 'E_SYNC_STATE_INVALID',
    });
  });
});

function harnessFor(now: string) {
  db = openDatabase(':memory:');
  const workspaceId = randomUUID();
  const profileId = randomUUID();
  const deviceOne = randomUUID();
  const deviceTwo = randomUUID();
  const workspaceKey = generateWorkspaceKey();
  const crypto = new EnvelopeCrypto(deriveProfileStateKey(workspaceKey));
  const localStates = new Map<string, BrowserStorageState>();
  const cloud = new ProfileStateCloud();
  const sessionFor = (deviceId: string): AuthSessionInfo => ({
    user: {
      id: randomUUID(),
      email: 'state-sync@example.com',
      displayName: 'State Sync',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    },
    workspace: { id: workspaceId, ownerUserId: randomUUID(), createdAt: now },
    deviceId,
    accessExpiresAt: now,
  });
  const keys = { profileStateCrypto: () => crypto } as WorkspaceKeys;
  const serviceFor = (deviceId: string): ProfileStateSyncService => {
    const session = sessionFor(deviceId);
    const auth = {
      getSession: () => session,
      authorized: <T>(path: string, options: AuthorizedOptions = {}): Promise<T> =>
        cloud.authorized<T>(path, options),
    } as AuthClient;
    return new ProfileStateSyncService({
      auth,
      keys,
      states: { reveal: (id: string) => localStates.get(id) },
      db: db!,
      now: () => new Date(now),
    });
  };
  return {
    workspaceId,
    profileId,
    deviceOne,
    deviceTwo,
    crypto,
    localStates,
    cloud,
    service: serviceFor(deviceOne),
    serviceFor,
  };
}

function sameCheckpoint(left: ProfileStateSyncObject, right: ProfileStateSyncObject): boolean {
  return (
    left.descriptor.workspaceId === right.descriptor.workspaceId &&
    left.descriptor.profileId === right.descriptor.profileId &&
    left.descriptor.deviceId === right.descriptor.deviceId &&
    left.descriptor.stateGeneration === right.descriptor.stateGeneration
  );
}

function outboxCount(handle: ShadowEdgeDb | undefined): number {
  return Number(
    (
      handle!.db
        .prepare("SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'profile_state_sync_outbox:%'")
        .get() as { count: number }
    ).count,
  );
}

function state(secret: string): BrowserStorageState {
  return {
    cookies: [
      {
        name: 'session',
        value: secret,
        domain: '.example.com',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
    ],
    origins: [
      {
        origin: 'https://example.com',
        localStorage: [{ name: 'token', value: secret }],
        indexedDB: [{ name: 'account', version: 1, stores: [] }],
        opfs: [{ path: 'state.bin', type: 'file', base64: 'AAEC' }],
      },
    ],
    sessionStorage: [
      {
        url: 'https://example.com/form',
        origin: 'https://example.com',
        items: [{ name: 'draft', value: secret }],
      },
    ],
    openTabs: ['https://example.com/orders'],
    history: {
      database: Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.from(secret)]).toString('base64'),
    },
  };
}
