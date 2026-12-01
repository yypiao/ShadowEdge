import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createConsoleLogger,
  ShadowEdgeError,
  type BrowserProfile,
  type IpcEventName,
  type IpcEvents,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver, type RunningInstance } from '@shadowedge/kernel';
import { createHandlers } from '../src/main/handlers.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('桌面环境启动生命周期', () => {
  let dir: string;
  let handle: ShadowEdgeDb | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-lifecycle-'));
  });

  afterEach(() => {
    handle?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('启动失败后数据库与事件都回滚为 idle，且不创建会话', async () => {
    handle = openDatabase(':memory:');
    const profiles = new ProfileRepository(handle);
    const runtime = new KernelRuntimeService(join(dir, 'config'), {});
    runtime.configure({ fallbackPolicy: 'require-chromium-cdp' });
    const kernel = new BrowserKernel({ drivers: [{
      name: 'deterministic-launch-failure',
      launch: async () => {
        throw new ShadowEdgeError('E_KERNEL_LAUNCH_FAILED', '注入的启动失败');
      },
    }] });
    const statuses: Array<{ event: IpcEventName; payload: IpcEvents[IpcEventName] }> = [];
    const states = new StorageStateRepository(handle, new EnvelopeCrypto('00'.repeat(32)));
    const handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'launch-failure' }),
      emit: (event, payload) => statuses.push({ event, payload }),
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      accountRepo: new AccountRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: states,
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: runtime, kernel,
      profilesDir: join(dir, 'profiles'),
    });
    const profile = await handlers['profile:create']({
      name: 'launch-failure',
      platform: 'host',
      fingerprintSeed: 'launch-failure',
    });
    states.save(profile.id, {
      cookies: [], origins: [],
      history: { database: Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(32)]).toString('base64') },
    });

    await expect(handlers['profile:launch']({ profileId: profile.id })).rejects.toMatchObject({
      code: 'E_KERNEL_LAUNCH_FAILED',
    });
    expect(existsSync(profile.storage.userDataDir)).toBe(false);
    expect(states.reveal(profile.id)?.history).toBeDefined();
    expect(profiles.get(profile.id)).toMatchObject({
      status: 'idle',
    } satisfies Partial<BrowserProfile>);
    expect(statuses).toEqual([
      { event: 'profile:status', payload: { profileId: profile.id, status: 'launching' } },
      { event: 'profile:status', payload: { profileId: profile.id, status: 'idle' } },
    ]);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual({ count: 0 });
    expect(
      handle.db
        .prepare("SELECT COUNT(*) AS count FROM audit_local WHERE action = 'profile:launch-failed'")
        .get(),
    ).toEqual({ count: 1 });
  });

  it('并发启动共享会话且删除保护不会覆盖已有状态', async () => {
    handle = openDatabase(':memory:');
    const profiles = new ProfileRepository(handle);
    const runtime = new KernelRuntimeService(join(dir, 'config'), {});
    let release!: (instance: RunningInstance) => void;
    const pending = new Promise<RunningInstance>((resolve) => {
      release = resolve;
    });
    const driver: KernelDriver = { name: 'delayed', launch: async () => pending };
    const kernel = new BrowserKernel({ drivers: [driver] });
    const handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'launch-concurrency' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      accountRepo: new AccountRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: new StorageStateRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: runtime,
      kernel,
    });
    const profile = await handlers['profile:create']({
      name: 'launch-concurrency',
      fingerprintSeed: 'launch-concurrency',
    });

    const launching = handlers['profile:launch']({ profileId: profile.id });
    await expect.poll(() => profiles.get(profile.id)?.status).toBe('launching');
    const concurrent = handlers['profile:launch']({ profileId: profile.id });
    await expect(handlers['profile:delete'](profile.id)).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
    });
    expect(profiles.get(profile.id)?.status).toBe('launching');

    release({
      profileId: profile.id,
      startedAt: new Date().toISOString(),
      onExit: () => undefined,
      close: async () => undefined,
    });
    const [firstResult, secondResult] = await Promise.all([launching, concurrent]);
    expect(secondResult.sessionId).toBe(firstResult.sessionId);
    expect(profiles.get(profile.id)?.status).toBe('running');
    await expect(handlers['profile:delete'](profile.id)).rejects.toMatchObject({
      code: 'E_PROFILE_BUSY',
    });
    await handlers['profile:close'](profile.id);
    await handlers['profile:delete'](profile.id);
    expect(profiles.getIncludingDeleted(profile.id)?.deletedAt).toBeDefined();
    await handlers['profile:deletePermanent'](profile.id);
    expect(profiles.get(profile.id)).toBeUndefined();
  });
});
