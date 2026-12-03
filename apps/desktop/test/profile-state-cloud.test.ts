import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createConsoleLogger,
  type BrowserStorageState,
  type ProfileStateSyncDescriptor,
  type ProfileStateSyncObject,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import type { AuthClient } from '../src/main/services/auth-client.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { managedProfilePath } from '../src/main/services/profile-directory.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import type { ProfileStateSyncService } from '../src/main/services/profile-state-sync.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('云端登录态 IPC 与恢复保护', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let states: StorageStateRepository;
  let kernel: BrowserKernel;
  let handlers: Handlers;
  let descriptor: ProfileStateSyncDescriptor;
  let calls: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-state-cloud-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('55'.repeat(32));
    profiles = new ProfileRepository(handle);
    states = new StorageStateRepository(handle, crypto);
    const driver: KernelDriver = {
      name: 'state-cloud-test',
      launch: async ({ profile }) => ({
        profileId: profile.id,
        startedAt: new Date().toISOString(),
        onExit: () => undefined,
        close: async () => undefined,
      }),
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    calls = [];
    const cloudService = {
      list: async (profileId: string): Promise<ProfileStateSyncObject[]> => {
        calls.push(`list:${profileId}`);
        return [
          {
            descriptor,
            envelope: {
              ciphertext: 'ciphertext-must-stay-in-main',
              wrappedKey: 'wrapped',
              iv: 'iv',
              payloadHash: '0'.repeat(64),
              keyVersion: 1,
              schemaVersion: 1,
            },
          },
        ];
      },
      uploadCurrent: async (profileId: string) => {
        calls.push(`upload:${profileId}`);
        return { created: true, descriptor };
      },
      download: async (profileId: string, deviceId: string, stateGeneration: number) => {
        calls.push(`download:${profileId}:${deviceId}:${stateGeneration}`);
        return { descriptor, state: state('cloud-secret') };
      },
    } as ProfileStateSyncService;
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'profile-state-cloud' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, crypto),
      accountRepo: new AccountRepository(handle, crypto),
      authClient: { getSession: () => undefined } as AuthClient,
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: states,
      profileStateSync: cloudService,
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      kernel,
      profilesDir: join(dir, 'profiles'),
      rpaArtifactsDir: join(dir, 'rpa'),
    });
  });

  afterEach(async () => {
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('列表只暴露描述符，恢复必须确认并自动保留本机安全版本', async () => {
    const profile = await handlers['profile:create']({
      name: 'cloud-shop',
      fingerprintSeed: 'cloud-shop',
    });
    descriptor = cloudDescriptor(profile.id);
    states.save(profile.id, state('local-secret'));

    const listed = await handlers['profileState:listCloud'](profile.id);
    expect(listed).toEqual([descriptor]);
    expect(JSON.stringify(listed)).not.toContain('ciphertext-must-stay-in-main');
    await expect(
      handlers['profileState:restoreCloud']({
        profileId: profile.id,
        deviceId: descriptor.deviceId,
        stateGeneration: 7,
        confirmed: false,
      }),
    ).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    expect(states.reveal(profile.id)).toEqual(state('local-secret'));

    await expect(
      handlers['profileState:restoreCloud']({
        profileId: randomUUID(),
        deviceId: descriptor.deviceId,
        stateGeneration: 7,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_PROFILE_NOT_FOUND' });
    expect(calls.some((call) => call.startsWith('download:'))).toBe(false);

    const staleDirectory = managedProfilePath(join(dir, 'profiles'), profile.id);
    mkdirSync(staleDirectory, { recursive: true });
    await expect(
      handlers['profileState:restoreCloud']({
        profileId: profile.id,
        deviceId: descriptor.deviceId,
        stateGeneration: 7,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_STORAGE_STATE_FAILED' });
    expect(existsSync(staleDirectory)).toBe(true);
    rmSync(staleDirectory, { recursive: true });

    const restored = await handlers['profileState:restoreCloud']({
      profileId: profile.id,
      deviceId: descriptor.deviceId,
      stateGeneration: 7,
      confirmed: true,
    });
    expect(restored).toMatchObject({ restored: true, descriptor });
    expect(restored.safetyVersion).toMatchObject({ reason: 'before-restore' });
    expect(states.reveal(profile.id)).toEqual(state('cloud-secret'));
    expect(states.listVersions(profile.id).versions[0]).toMatchObject({ reason: 'before-restore' });

    await expect(handlers['profileState:upload'](profile.id)).resolves.toMatchObject({
      created: true,
      descriptor: { stateGeneration: 7 },
    });
    const audit = await handlers['audit:list']({});
    expect(audit.map((item) => item.action)).toEqual(
      expect.arrayContaining(['profileState:restoreCloud', 'profileState:upload']),
    );
  });

  it('运行中环境禁止上传和云端恢复，且不会触发网络操作', async () => {
    const profile = await handlers['profile:create']({
      name: 'running-shop',
      fingerprintSeed: 'running-shop',
    });
    descriptor = cloudDescriptor(profile.id);
    states.save(profile.id, state('local-secret'));
    await kernel.launch(profile, {});

    await expect(handlers['profileState:upload'](profile.id)).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
    });
    await expect(
      handlers['profileState:restoreCloud']({
        profileId: profile.id,
        deviceId: descriptor.deviceId,
        stateGeneration: 7,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_PROFILE_BUSY' });
    expect(calls).toEqual([]);
    expect(states.reveal(profile.id)).toEqual(state('local-secret'));
  });

  it('认证服务已启用但未登录时返回空会话，不误报服务不可用', async () => {
    await expect(handlers['auth:getSession'](undefined)).resolves.toBeUndefined();
  });
});

function cloudDescriptor(profileId: string): ProfileStateSyncDescriptor {
  return {
    workspaceId: randomUUID(),
    profileId,
    deviceId: randomUUID(),
    stateGeneration: 7,
    capturedAt: '2026-12-03T03:00:00.000Z',
    reason: 'close',
    schemaVersion: 1,
    summary: {
      cookieCount: 1,
      originCount: 1,
      indexedDbCount: 0,
      opfsFileCount: 0,
      openTabCount: 1,
    },
    plaintextBytes: 100,
  };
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
    origins: [{ origin: 'https://example.com', localStorage: [{ name: 'token', value: secret }] }],
    openTabs: ['https://example.com/dashboard'],
  };
}
