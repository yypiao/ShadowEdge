import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsoleLogger, DIRECT_PROXY_ID } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('单环境快捷维护能力（克隆、Cookie 导出/清空、缓存清理、转移、多开设置）', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let storageStates: StorageStateRepository;
  let handlers: Handlers;
  let kernel: BrowserKernel;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-maintenance-'));
    handle = openDatabase(':memory:');
    profiles = new ProfileRepository(handle);
    const crypto = new EnvelopeCrypto('44'.repeat(32));
    storageStates = new StorageStateRepository(handle, crypto);
    const driver: KernelDriver = {
      name: 'test',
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
      logger: createConsoleLogger({ test: 'profile-maintenance' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, crypto),
      accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: storageStates,
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      kernel,
      profilesDir: join(dir, 'profiles'),
      saveProfileBackup: async () => join(dir, 'backup.sebackup'),
    });
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('支持持久化多开设置（allowMultiOpen）并克隆出独立指纹窗口', async () => {
    const source = await handlers['profile:create']({
      name: '日区店铺',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
      tags: ['核心', 'JP'],
      startupUrls: ['https://example.com/jp'],
      notes: '主力店',
      allowMultiOpen: false,
    });
    expect(source.allowMultiOpen).toBe(false);

    const cloned = await handlers['profile:clone']({
      profileId: source.id,
      count: 2,
      name: '日区克隆',
    });
    expect(cloned.profiles).toHaveLength(2);
    expect(cloned.profiles[0]!.name).toBe('日区克隆-01');
    expect(cloned.profiles[1]!.name).toBe('日区克隆-02');
    expect(cloned.profiles[0]!.allowMultiOpen).toBe(false);
    expect(cloned.profiles[0]!.tags).toEqual(['核心', 'JP']);
    expect(cloned.profiles[0]!.startupUrls).toEqual(['https://example.com/jp']);
    expect(cloned.profiles[0]!.fingerprint.seed).not.toBe(source.fingerprint.seed);
    expect(cloned.profiles[1]!.fingerprint.seed).not.toBe(cloned.profiles[0]!.fingerprint.seed);

    const updated = await handlers['profile:update']({
      id: source.id,
      patch: { allowMultiOpen: true },
    });
    expect(updated.allowMultiOpen).toBe(true);
  });

  it('支持导出 Cookie、替换模式导入 Cookie、以及清空 Cookie', async () => {
    const profile = await handlers['profile:create']({
      name: 'Cookie测试',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
    });

    const imported = await handlers['profile:importCookies']({
      profileId: profile.id,
      cookiesJson: JSON.stringify([
        { name: 'sid', value: 'v1', domain: '.example.com', path: '/', httpOnly: true, secure: true },
        { name: 'pref', value: 'dark', domain: '.example.com', path: '/', httpOnly: false, secure: true },
      ]),
    });
    expect(imported.totalCookies).toBe(2);

    const exported = await handlers['profile:exportCookies'](profile.id);
    expect(exported.cookieCount).toBe(2);
    expect(JSON.parse(exported.cookiesJson)).toHaveLength(2);

    // 替换模式只保留新集合
    const replaced = await handlers['profile:importCookies']({
      profileId: profile.id,
      cookiesJson: JSON.stringify([
        { name: 'only_one', value: 'v2', domain: '.example.com', path: '/', httpOnly: true, secure: true },
      ]),
      mode: 'replace',
    });
    expect(replaced.totalCookies).toBe(1);

    // 清空 Cookie 同时移除本地 Cookies 文件和状态快照中的 Cookie
    const cookieFile = join(profile.storage.userDataDir, 'Default', 'Network', 'Cookies');
    mkdirSync(join(profile.storage.userDataDir, 'Default', 'Network'), { recursive: true });
    writeFileSync(cookieFile, 'dummy');

    const cleared = await handlers['profile:clearCookies'](profile.id);
    expect(cleared.clearedCookies).toBe(1);
    expect(existsSync(cookieFile)).toBe(false);
    expect((await handlers['profile:exportCookies'](profile.id)).cookieCount).toBe(0);
  });

  it('清空窗口缓存时保留 Cookie，且运行中的环境拒绝清空缓存', async () => {
    const profile = await handlers['profile:create']({
      name: '缓存测试',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
    });

    await handlers['profile:importCookies']({
      profileId: profile.id,
      cookiesJson: JSON.stringify([
        { name: 'keep_me', value: 'ok', domain: '.example.com', path: '/', httpOnly: true, secure: true },
      ]),
    });

    const cacheDir = join(profile.storage.userDataDir, 'Default', 'Cache');
    const cookieFile = join(profile.storage.userDataDir, 'Default', 'Cookies');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'entry'), 'cached-bytes');
    writeFileSync(cookieFile, 'cookie-db');

    const result = await handlers['profile:clearCache']({ profileId: profile.id, scope: 'all' });
    expect(result.clearedEntries).toBeGreaterThanOrEqual(1);
    expect(existsSync(cacheDir)).toBe(false);
    expect(existsSync(cookieFile)).toBe(true);
    expect((await handlers['profile:exportCookies'](profile.id)).cookieCount).toBe(1);

    // 空闲环境也支持导出窗口加密备份
    const exportedBackup = await handlers['profile:export']({
      profileId: profile.id,
      passphrase: 'strong-passphrase-1234',
    });
    expect(exportedBackup.cookieCount).toBe(1);
  });

  it('支持单环境转移归属人给目标成员', async () => {
    const profile = await handlers['profile:create']({
      name: '转移测试',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
    });
    const transferred = await handlers['profile:transfer']({
      profileId: profile.id,
      toUserId: 'member-alice',
    });
    expect(transferred.ownerId).toBe('member-alice');
    expect((await handlers['profile:get'](profile.id)).ownerId).toBe('member-alice');
  });

  it('双模式供应：免费自定义上限 20 个（回收站释放额度），托管设备不占额度且到期阻断启动', async () => {
    const createdIds: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const p = await handlers['profile:create']({
        name: `custom-${i}`,
        proxyId: DIRECT_PROXY_ID,
        backupProxyId: '',
        provisioningMode: 'custom',
      });
      createdIds.push(p.id);
    }

    // 第 21 个自定义环境被拦截
    await expect(handlers['profile:create']({
      name: 'custom-21',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
      provisioningMode: 'custom',
    })).rejects.toThrow(/免费版最多支持 20 个自定义环境/);

    // 托管设备环境不受 20 个自定义额度限制
    const managed = await handlers['profile:create']({
      name: 'managed-us-01',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
      provisioningMode: 'managed',
      managedDevice: {
        orderId: 'order-001',
        skuCode: 'us-isp-static',
        region: '美国静态住宅',
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        autoRenew: true,
      },
    });
    expect(managed.provisioningMode).toBe('managed');
    expect(managed.managedDevice?.region).toBe('美国静态住宅');

    // 已满 20 个自定义时，托管环境不能降级为自定义
    await expect(handlers['profile:update']({
      id: managed.id,
      patch: { provisioningMode: 'custom', managedDevice: null },
    })).rejects.toThrow(/免费版最多支持 20 个自定义环境/);

    // 移入回收站后释放 1 个自定义额度，可再创建 1 个自定义，且回收站恢复会受限
    await handlers['profile:delete'](createdIds[0]!);
    const replacement = await handlers['profile:create']({
      name: 'custom-replacement',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
    });
    expect(replacement.provisioningMode).toBe('custom');
    await expect(handlers['profile:restore'](createdIds[0]!)).rejects.toThrow(/免费版最多支持 20 个自定义环境/);

    // 到期托管设备启动时明确拦截，不回退直连
    const expiredManaged = await handlers['profile:create']({
      name: 'managed-expired',
      proxyId: DIRECT_PROXY_ID,
      backupProxyId: '',
      provisioningMode: 'managed',
      managedDevice: {
        orderId: 'order-expired',
        skuCode: 'uk-isp-static',
        region: '英国静态住宅',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        autoRenew: false,
      },
    });
    await expect(handlers['profile:launch']({ profileId: expiredManaged.id }))
      .rejects.toThrow(/托管设备已到期/);
  });
});
