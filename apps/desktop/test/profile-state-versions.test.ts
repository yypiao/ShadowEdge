import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsoleLogger, type BrowserStorageState } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { managedProfilePath } from '../src/main/services/profile-directory.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('登录态版本管理与安全恢复', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let states: StorageStateRepository;
  let kernel: BrowserKernel;
  let handlers: Handlers;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-state-versions-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('66'.repeat(32));
    profiles = new ProfileRepository(handle);
    states = new StorageStateRepository(handle, crypto);
    const driver: KernelDriver = {
      name: 'state-version-test',
      launch: async ({ profile }) => ({
        profileId: profile.id,
        startedAt: new Date().toISOString(),
        onExit: () => undefined,
        close: async () => undefined,
      }),
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'profile-state-versions' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, crypto),
      accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: states,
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

  it('版本密文不泄密，恢复前自动保护当前状态，且阻止跨环境和未收口目录恢复', async () => {
    const profile = await handlers['profile:create']({ name: 'version-shop', fingerprintSeed: 'version-shop' });
    await expect(handlers['profileState:checkpoint'](profile.id)).rejects.toMatchObject({ code: 'E_STORAGE_STATE_NOT_FOUND' });

    const v1 = state('cookie-v1', 'local-v1', 1);
    states.save(profile.id, v1);
    const first = await handlers['profileState:checkpoint'](profile.id);
    expect(first).toMatchObject({ reason: 'manual', cookieCount: 1, originCount: 1, openTabCount: 1 });
    expect(states.reveal(profile.id)).toEqual(v1);

    const v2 = state('cookie-v2', 'local-v2', 2);
    states.save(profile.id, v2);
    const second = await handlers['profileState:checkpoint'](profile.id);
    expect(second.cookieCount).toBe(2);
    const listed = await handlers['profileState:listVersions'](profile.id);
    expect(listed.current).toMatchObject({ cookieCount: 2, originCount: 1, openTabCount: 1 });
    expect(listed.versions.map((version) => version.id)).toEqual([second.id, first.id]);
    expect(JSON.stringify(listed)).not.toContain('cookie-v1');
    expect(JSON.stringify(listed)).not.toContain('local-v2');
    const encrypted = handle.db.prepare(
      `SELECT GROUP_CONCAT(state_ciphertext || state_wrapped_key || state_iv, '') AS payload
       FROM profile_storage_state_versions`,
    ).get() as { payload: string };
    expect(encrypted.payload).not.toContain('cookie-v1');
    expect(encrypted.payload).not.toContain('local-v2');

    await expect(handlers['profileState:restore']({ profileId: profile.id, versionId: first.id, confirmed: false }))
      .rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    expect(states.reveal(profile.id)).toEqual(v2);

    const other = await handlers['profile:create']({ name: 'other-shop', fingerprintSeed: 'other-shop' });
    await expect(handlers['profileState:restore']({ profileId: other.id, versionId: first.id, confirmed: true }))
      .rejects.toMatchObject({ code: 'E_STORAGE_STATE_NOT_FOUND' });

    const directory = managedProfilePath(join(dir, 'profiles'), profile.id);
    mkdirSync(directory, { recursive: true });
    await expect(handlers['profileState:restore']({ profileId: profile.id, versionId: first.id, confirmed: true }))
      .rejects.toMatchObject({ code: 'E_STORAGE_STATE_FAILED' });
    expect(states.reveal(profile.id)).toEqual(v2);
    rmSync(directory, { recursive: true });

    const restored = await handlers['profileState:restore']({ profileId: profile.id, versionId: first.id, confirmed: true });
    expect(restored.restored).toBe(true);
    expect(restored.version.id).toBe(first.id);
    expect(restored.safetyVersion).toMatchObject({ reason: 'before-restore', cookieCount: 2 });
    expect(states.reveal(profile.id)).toEqual(v1);
    const after = await handlers['profileState:listVersions'](profile.id);
    expect(after.versions).toHaveLength(3);
    expect(after.versions[0]?.reason).toBe('before-restore');
    expect(after.current?.cookieCount).toBe(1);

    await kernel.launch(profile, {});
    await expect(handlers['profileState:restore']({ profileId: profile.id, versionId: second.id, confirmed: true }))
      .rejects.toMatchObject({ code: 'E_PROFILE_BUSY' });
    expect(states.reveal(profile.id)).toEqual(v1);
    expect(existsSync(directory)).toBe(false);
  });

  it('每个环境只保留最新 8 个版本，删除环境会级联清理历史密文', async () => {
    const profile = await handlers['profile:create']({ name: 'retention-shop', fingerprintSeed: 'retention-shop' });
    const ids: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      states.save(profile.id, state(`cookie-${index}`, `local-${index}`, 1));
      const version = await handlers['profileState:checkpoint'](profile.id);
      ids.push(version.id);
    }
    const listed = await handlers['profileState:listVersions'](profile.id);
    expect(listed.versions).toHaveLength(8);
    expect(listed.versions.some((version) => version.id === ids[0])).toBe(false);
    expect(listed.versions.some((version) => version.id === ids[1])).toBe(false);
    expect(listed.versions[0]?.id).toBe(ids[9]);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_state_versions').get()).toMatchObject({ count: 8 });

    await handlers['profile:delete'](profile.id);
    await handlers['profile:deletePermanent'](profile.id);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_state_versions').get()).toMatchObject({ count: 0 });
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_states').get()).toMatchObject({ count: 0 });
  });
});

function state(cookie: string, local: string, cookieCount: number): BrowserStorageState {
  return {
    cookies: Array.from({ length: cookieCount }, (_, index) => ({
      name: `session-${index}`,
      value: index === 0 ? cookie : `${cookie}-${index}`,
      domain: '.example.com',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    })),
    origins: [{ origin: 'https://example.com', localStorage: [{ name: 'login', value: local }] }],
    openTabs: ['https://example.com/dashboard'],
  };
}
