import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createConsoleLogger,
  DIRECT_PROXY_ID,
  LOCAL_BACKUP_PROXY_ID,
  ShadowEdgeError,
  CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
  CURRENT_FINGERPRINT_PORTRAIT_VERSION,
  LEGACY_PLATFORM_POLICY_CATALOG_VERSION,
  type BrowserProfile,
  type ProfileUpdateInput,
} from '@shadowedge/core';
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

describe('环境分组、编辑与删除', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let groups: GroupRepository;
  let handlers: Handlers;
  let kernel: BrowserKernel;
  let proxyProbeFailure: boolean;
  let launchCount: number;
  let driverLaunchBarrier: Promise<void> | undefined;
  let inventoryFileName: string;
  let inventoryContents: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-management-'));
    handle = openDatabase(':memory:');
    profiles = new ProfileRepository(handle);
    groups = new GroupRepository(handle);
    const crypto = new EnvelopeCrypto('55'.repeat(32));
    const driver: KernelDriver = {
      name: 'test', launch: async ({ profile }) => {
        launchCount += 1;
        await driverLaunchBarrier;
        return {
          profileId: profile.id, startedAt: new Date().toISOString(),
          onExit: () => undefined, close: async () => undefined,
        };
      },
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    proxyProbeFailure = false;
    launchCount = 0;
    driverLaunchBarrier = undefined;
    inventoryFileName = '';
    inventoryContents = '';
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'profile-management' }), emit: () => undefined,
      profileRepo: profiles, groupRepo: groups,
      proxyRepo: new ProxyRepository(handle, crypto), accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle), storageStateRepo: new StorageStateRepository(handle, crypto),
      audit: new AuditLog(handle), sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}), kernel,
      profilesDir: join(dir, 'profiles'),
      saveProfileInventory: async (fileName, contents) => {
        inventoryFileName = fileName;
        inventoryContents = contents;
        return join(dir, 'inventory.csv');
      },
      probeProxyHealth: async (proxyId) => {
        if (proxyProbeFailure) {
          throw new ShadowEdgeError('E_PROXY_UNREACHABLE', 'test proxy unavailable', { retryable: true });
        }
        return {
          proxyId, checkedAt: new Date().toISOString(), reachable: true, exitIp: '101.226.10.86',
          geo: { country: 'China', countryCode: 'CN', timezone: 'Asia/Shanghai', latitude: 31.23, longitude: 121.47 },
        };
      },
    });
  });

  afterEach(async () => {
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('创建与编辑只修改白名单字段，启动 URL 规范化且路径绝对隔离', async () => {
    const group = await handlers['profileGroup:save']({ name: '美区店铺', color: '#1976d2' });
    const profile = await handlers['profile:create']({
      name: 'shop-one', groupId: group.id, notes: '主店',
      startupUrls: ['https://example.com/dashboard'], fingerprintSeed: 'management-one',
    });
    expect(isAbsolute(profile.storage.userDataDir)).toBe(true);
    const auditEvents = await handlers['audit:list']({ targetType: 'profile', targetId: profile.id });
    expect(auditEvents).toEqual([
      expect.objectContaining({ action: 'profile:create', targetId: profile.id, detail: { name: 'shop-one' } }),
    ]);
    expect(profile.groupId).toBe(group.id);
    expect(profile.startupUrls).toEqual(['https://example.com/dashboard']);
    const originalFingerprint = profile.fingerprint;
    const originalDirectory = profile.storage.userDataDir;
    const runtimePatch: ProfileUpdateInput & Record<string, unknown> = {
      name: 'shop-renamed', groupId: group.id, startupUrls: ['http://localhost:8080/start'],
      status: 'running', fingerprint: { seed: 'attacker' }, storage: { userDataDir: '/tmp/attacker' },
    };
    const updated = await handlers['profile:update']({ id: profile.id, patch: runtimePatch });
    expect(updated.name).toBe('shop-renamed');
    expect(updated.status).toBe('idle');
    expect(updated.fingerprint).toEqual(originalFingerprint);
    expect(updated.storage.userDataDir).toBe(originalDirectory);
    expect(updated.startupUrls).toEqual(['http://localhost:8080/start']);
    const ungrouped = await handlers['profile:update']({ id: profile.id, patch: { groupId: null } });
    expect(ungrouped.groupId).toBeUndefined();
    await expect(handlers['profile:update']({
      id: profile.id, patch: { startupUrls: ['file:///etc/passwd'] },
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
  });

  it('按当前顺序导出环境清单，转义表格公式且不输出备注、指纹或登录态', async () => {
    const group = await handlers['profileGroup:save']({ name: '美区,重点' });
    const first = await handlers['profile:create']({
      name: '=危险店铺名',
      groupId: group.id,
      platformTag: 'amazon',
      tags: ['重点', '待复核,欧洲'],
      notes: '不应导出的私人备注',
      startupUrls: ['https://example.com/?token=should-not-export'],
      fingerprintSeed: 'fingerprint-secret-seed',
    });
    const second = await handlers['profile:create']({ name: 'second-shop' });
    await handlers['profile:update']({ id: second.id, patch: { favorite: true } });

    const result = await handlers['profile:exportInventory']({
      profileIds: [second.id, first.id, second.id],
    });

    expect(result).toMatchObject({
      saved: true,
      path: join(dir, 'inventory.csv'),
      exportedCount: 2,
    });
    expect(inventoryFileName).toMatch(/^shadowedge-environments-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(inventoryContents.startsWith('\uFEFF"环境ID","环境名称","平台"')).toBe(true);
    expect(inventoryContents).toContain('"\'=危险店铺名"');
    expect(inventoryContents).toContain('"美区,重点"');
    expect(inventoryContents).toContain('"重点、待复核,欧洲"');
    expect(inventoryContents).toContain('"是","空闲"');
    expect(inventoryContents.indexOf(second.id)).toBeLessThan(inventoryContents.indexOf(first.id));
    expect(inventoryContents.split(second.id)).toHaveLength(2);
    expect(inventoryContents).not.toContain('不应导出的私人备注');
    expect(inventoryContents).not.toContain('should-not-export');
    expect(inventoryContents).not.toContain('fingerprint-secret-seed');
    expect(inventoryContents).not.toContain('proxyId');

    const auditEvents = await handlers['audit:list']({ targetType: 'profile', limit: 200 });
    expect(auditEvents.some((event) => event.action === 'profile:exportInventory')).toBe(true);
    await expect(handlers['profile:exportInventory']({ profileIds: [] }))
      .rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
  });

  it('仅开放时区、语言和坐标纠偏，核心画像不可随补丁篡改', async () => {
    const profile = await handlers['profile:create']({
      name: 'fingerprint-environment-edit', fingerprintSeed: 'fingerprint-environment-edit',
    });
    const runtimePatch: ProfileUpdateInput & Record<string, unknown> = {
      fingerprintOverrides: {
        timezone: 'Europe/Berlin', languages: ['de-DE', 'de', 'en-US'],
        geolocation: { latitude: 52.52, longitude: 13.405, accuracy: 50 },
        seed: 'attacker', userAgent: 'attacker', hardware: { deviceMemoryGb: 1 },
      },
    };
    const updated = await handlers['profile:update']({ id: profile.id, patch: runtimePatch });
    expect(updated.fingerprint).toMatchObject({
      seed: profile.fingerprint.seed,
      userAgent: profile.fingerprint.userAgent,
      timezone: 'Europe/Berlin', languages: ['de-DE', 'de', 'en-US'],
      geolocation: { latitude: 52.52, longitude: 13.405, accuracy: 50 },
    });
    expect(updated.fingerprint.hardware).toEqual(profile.fingerprint.hardware);
    expect(updated).not.toHaveProperty('fingerprintOverrides');
    expect(await handlers['fingerprint:audit'](profile.id)).toEqual({ consistent: true, issues: [] });
    expect(profiles.get(profile.id)?.fingerprint.timezone).toBe('Europe/Berlin');

    const cleared = await handlers['profile:update']({
      id: profile.id, patch: { fingerprintOverrides: { geolocation: undefined } },
    });
    expect(cleared.fingerprint.geolocation).toBeUndefined();
    expect(cleared.fingerprint.timezone).toBe('Europe/Berlin');
  });

  it('通过专用白名单能力随机更换核心指纹，同时保留地理纠偏', async () => {
    const profile = await handlers['profile:create']({
      name: 'rotate-fingerprint', fingerprintSeed: 'rotate-fingerprint-before',
    });
    const located = await handlers['profile:update']({
      id: profile.id,
      patch: {
        fingerprintOverrides: {
          timezone: 'Europe/Berlin',
          languages: ['de-DE', 'de'],
          geolocation: { latitude: 52.52, longitude: 13.405, accuracy: 50 },
        },
      },
    });
    // 模拟旧环境：轮换是显式生成新身份，应升级到当前画像规则而不是继续使用旧规则。
    profiles.save({
      ...located,
      fingerprint: { ...located.fingerprint, portraitVersion: 2 },
    });

    const rotated = await handlers['fingerprint:rotate'](profile.id);

    expect(rotated.id).toBe(profile.id);
    expect(rotated.fingerprint.seed).not.toBe(located.fingerprint.seed);
    expect(rotated.fingerprint.catalogVersion).toBe(located.fingerprint.catalogVersion);
    expect(rotated.fingerprint.portraitVersion).toBe(CURRENT_FINGERPRINT_PORTRAIT_VERSION);
    expect(rotated.fingerprint.platform).toBe(located.fingerprint.platform);
    expect(rotated.fingerprint.timezone).toBe('Europe/Berlin');
    expect(rotated.fingerprint.languages).toEqual(['de-DE', 'de']);
    expect(rotated.fingerprint.geolocation).toEqual({ latitude: 52.52, longitude: 13.405, accuracy: 50 });
    expect(rotated.storage).toEqual(profile.storage);
    expect(rotated.updatedAt >= profile.updatedAt).toBe(true);
    expect(await handlers['fingerprint:audit'](profile.id)).toEqual({ consistent: true, issues: [] });

    const auditEvents = await handlers['audit:list']({ targetType: 'profile', targetId: profile.id });
    expect(auditEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'fingerprint:rotate' }),
    ]));
    expect(JSON.stringify(auditEvents)).not.toContain(located.fingerprint.seed);
    expect(JSON.stringify(auditEvents)).not.toContain(rotated.fingerprint.seed);
  });

  it('星标状态可跨列表与仓储重载保留，且不改变手动显示顺序', async () => {
    const first = await handlers['profile:create']({ name: 'favorite-first' });
    const second = await handlers['profile:create']({ name: 'favorite-second' });
    expect(first.favorite).toBe(false);

    const starred = await handlers['profile:update']({
      id: first.id, patch: { favorite: true },
    });
    expect(starred.favorite).toBe(true);
    expect(profiles.get(first.id)?.favorite).toBe(true);
    expect(profiles.list().map((profile) => profile.id)).toEqual([first.id, second.id]);

    const unstarred = await handlers['profile:update']({
      id: first.id, patch: { favorite: false },
    });
    expect(unstarred.favorite).toBe(false);
    expect(profiles.list().find((profile) => profile.id === first.id)?.favorite).toBe(false);
    const auditEvents = await handlers['audit:list']({ targetType: 'profile', targetId: first.id });
    expect(auditEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'profile:update', detail: { fields: ['favorite'] } }),
    ]));
  });

  it('同一环境的并发启动共享一个请求，不重复恢复目录或打开浏览器', async () => {
    const profile = await handlers['profile:create']({ name: 'single-flight-launch' });
    let release = (): void => undefined;
    driverLaunchBarrier = new Promise<void>((resolve) => { release = resolve; });
    const first = handlers['profile:launch']({ profileId: profile.id });
    const second = handlers['profile:launch']({ profileId: profile.id });
    const third = handlers['profile:launch']({ profileId: profile.id });
    await vi.waitFor(() => expect(launchCount).toBe(1));
    release();
    const results = await Promise.all([first, second, third]);
    expect(results.map((result) => result.sessionId)).toEqual([
      results[0]!.sessionId, results[0]!.sessionId, results[0]!.sessionId,
    ]);
    expect(launchCount).toBe(1);
    expect(profiles.get(profile.id)?.status).toBe('running');
  });

  it('拒绝无效地理指纹输入并保持原环境不变', async () => {
    const profile = await handlers['profile:create']({ name: 'invalid-fingerprint-environment' });
    for (const fingerprintOverrides of [
      { timezone: 'Mars/Berlin' },
      { languages: ['not a locale'] },
      { geolocation: { latitude: 91, longitude: 13.405, accuracy: 50 } },
    ]) {
      await expect(handlers['profile:update']({
        id: profile.id, patch: { fingerprintOverrides },
      })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    }
    expect(profiles.get(profile.id)?.fingerprint).toEqual(profile.fingerprint);
  });

  it('保存时拒绝坐标与时区矛盾并保持原环境不变', async () => {
    const profile = await handlers['profile:create']({ name: 'mismatched-fingerprint-geolocation' });
    await expect(handlers['profile:update']({
      id: profile.id,
      patch: {
        fingerprintOverrides: {
          timezone: 'Europe/Berlin',
          geolocation: { latitude: 40.7128, longitude: -74.006, accuracy: 50 },
        },
      },
    })).rejects.toMatchObject({
      code: 'E_FINGERPRINT_INCONSISTENT',
      details: { issues: [expect.stringContaining('与时区 Europe/Berlin 不一致')] },
    });
    expect(profiles.get(profile.id)?.fingerprint).toEqual(profile.fingerprint);
  });

  it('一键跟随只返回实时主代理地理建议，不直接改写环境', async () => {
    await handlers['proxy:upsert']({
      id: 'cn-proxy', orgId: 'local', label: '中国主代理', protocol: 'http',
      host: '127.0.0.1', port: 8080, tags: [],
    });
    const profile = await handlers['profile:create']({ name: 'proxy-fingerprint-suggestion' });
    const suggestion = await handlers['fingerprint:resolveProxyOverrides']({ proxyId: 'cn-proxy' });
    expect(suggestion).toMatchObject({
      timezone: 'Asia/Shanghai', languages: ['zh-CN', 'zh'],
      geolocation: { accuracy: 50 },
    });
    expect(profiles.get(profile.id)?.fingerprint).toEqual(profile.fingerprint);
    proxyProbeFailure = true;
    await expect(handlers['fingerprint:resolveProxyOverrides']({ proxyId: 'cn-proxy' }))
      .rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE' });
  });

  it('仅未使用环境在编辑代理时跟随出口画像，已有使用记录不发生身份漂移', async () => {
    await handlers['proxy:upsert']({
      id: 'cn-proxy', orgId: 'local', label: '中国主代理', protocol: 'socks5',
      host: '127.0.0.1', port: 1080, password: 'secret', tags: [],
    });
    const profile = await handlers['profile:create']({ name: 'geo-follow-on-edit' });
    const updated = await handlers['profile:update']({ id: profile.id, patch: { proxyId: 'cn-proxy' } });
    expect(updated.fingerprint.timezone).toBe('Asia/Shanghai');
    expect(updated.fingerprint.languages).toEqual(['zh-CN', 'zh']);
    expect(updated.fingerprint.seed).toBe(profile.fingerprint.seed);

    const aligned = updated.fingerprint;
    profiles.save({ ...updated, lastUsedAt: new Date().toISOString() });
    const unchanged = await handlers['profile:update']({ id: profile.id, patch: { proxyId: 'cn-proxy' } });
    expect(unchanged.fingerprint).toEqual(aligned);
  });

  it('代理暂不可达仍允许保存配置，且保持已有指纹等待启动闸门复检', async () => {
    await handlers['proxy:upsert']({
      id: 'offline-proxy', orgId: 'local', label: '离线代理', protocol: 'socks5',
      host: '127.0.0.1', port: 1080, password: 'secret', tags: [],
    });
    const profile = await handlers['profile:create']({ name: 'offline-proxy-edit' });
    proxyProbeFailure = true;
    const updated = await handlers['profile:update']({
      id: profile.id, patch: { proxyId: 'offline-proxy', notes: '稍后检查链路' },
    });
    expect(updated.proxyId).toBe('offline-proxy');
    expect(updated.notes).toBe('稍后检查链路');
    expect(updated.fingerprint).toEqual(profile.fingerprint);
  });

  it('删除分组只解绑环境，回收站恢复后才允许永久清理账号、快照和目录', async () => {
    const group = await handlers['profileGroup:save']({ name: '待删除组' });
    const profile = await handlers['profile:create']({ name: 'delete-me', groupId: group.id });
    await handlers['profileGroup:delete'](group.id);
    expect(profiles.get(profile.id)?.groupId).toBeUndefined();
    const crypto = new EnvelopeCrypto('55'.repeat(32));
    await handlers['account:upsert']({
      profileId: profile.id, label: 'shop', origin: 'https://example.com', username: 'user',
      usernameSelector: '#user', passwordSelector: '#pass', password: 'secret',
    });
    new StorageStateRepository(handle, crypto).save(profile.id, { cookies: [], origins: [] });
    mkdirSync(profile.storage.userDataDir, { recursive: true });
    writeFileSync(join(profile.storage.userDataDir, 'marker'), 'delete');
    await handlers['profile:delete'](profile.id);
    expect(profiles.get(profile.id)).toBeUndefined();
    expect(profiles.getIncludingDeleted(profile.id)?.deletedAt).toBeDefined();
    expect(existsSync(profile.storage.userDataDir)).toBe(true);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM account_credentials').get()).toEqual({ count: 1 });
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_states').get()).toEqual({ count: 1 });
    expect(await handlers['profile:list']({ view: 'trash' })).toHaveLength(1);

    await handlers['profile:restore'](profile.id);
    expect(profiles.get(profile.id)?.deletedAt).toBeUndefined();
    await handlers['profile:delete'](profile.id);
    await handlers['profile:deletePermanent'](profile.id);
    expect(profiles.getIncludingDeleted(profile.id)).toBeUndefined();
    expect(existsSync(profile.storage.userDataDir)).toBe(false);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM account_credentials').get()).toEqual({ count: 0 });
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_states').get()).toEqual({ count: 0 });
  });


  it('标签去重并支持筛选、搜索和编辑', async () => {
    const profile = await handlers['profile:create']({
      name: 'tagged-shop', tags: [' Amazon ', '重点', 'amazon'], fingerprintSeed: 'tagged-shop',
    });
    expect(profile.tags).toEqual(['Amazon', '重点']);
    expect(await handlers['profile:list']({ tag: '重点' })).toHaveLength(1);
    expect(await handlers['profile:list']({ keyword: 'amazon' })).toHaveLength(1);
    expect(await handlers['profile:list']({ tag: 'eBay' })).toHaveLength(0);
    const updated = await handlers['profile:update']({ id: profile.id, patch: { tags: ['英国站', 'Amazon'] } });
    expect(updated.tags).toEqual(['英国站', 'Amazon']);
    expect(updated.fingerprint).toEqual(profile.fingerprint);
    await expect(handlers['profile:update']({ id: profile.id, patch: { tags: [' '] } })).rejects.toMatchObject({
      code: 'E_PROFILE_INVALID',
    });
  });

  it('正常环境不能绕过回收站直接永久删除', async () => {
    const profile = await handlers['profile:create']({ name: 'permanent-delete-guard' });
    await expect(handlers['profile:deletePermanent'](profile.id)).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    expect(profiles.get(profile.id)).toBeDefined();
  });

  it('运行或启动中禁止删除', async () => {
    const profile: BrowserProfile = await handlers['profile:create']({ name: 'busy-delete' });
    await handlers['profile:launch']({ profileId: profile.id });
    await expect(handlers['profile:delete'](profile.id)).rejects.toMatchObject({ code: 'E_PROFILE_BUSY' });
    await handlers['profile:close'](profile.id);
    await handlers['profile:delete'](profile.id);
  });

  it('切换站点只更新平台与启动页，seed 画像保持逐字段不变', async () => {
    const profile = await handlers['profile:create']({
      name: 'site-switch', fingerprintSeed: 'stable-site-seed', platformTag: 'amazon',
      platformSiteId: 'amazon-us', startupUrls: ['https://example.com/custom'],
    });
    expect(profile.startupUrls).toEqual(['https://www.amazon.com/', 'https://example.com/custom']);
    expect(profile.platformPolicyVersion).toBe(CURRENT_PLATFORM_POLICY_CATALOG_VERSION);
    const before = structuredClone(profile.fingerprint);
    profiles.save({ ...profile, platformPolicyVersion: LEGACY_PLATFORM_POLICY_CATALOG_VERSION });
    const switched = await handlers['profile:switchSite']({ profileId: profile.id, siteId: 'amazon-de' });
    expect(switched.opened).toBe(false);
    expect(switched.profile.platformTag).toBe('amazon');
    expect(switched.profile.platformSiteId).toBe('amazon-de');
    expect(switched.profile.platformPolicyVersion).toBe(CURRENT_PLATFORM_POLICY_CATALOG_VERSION);
    expect(switched.profile.startupUrls).toEqual(['https://www.amazon.de/']);
    expect(switched.profile.fingerprint).toEqual(before);
    expect(switched.profile.fingerprint.seed).toBe('stable-site-seed');
    const audit = handle.db.prepare(
      "SELECT detail FROM audit_local WHERE action = 'profile:switch-site' AND target_id = ?",
    ).get(profile.id) as { detail: string };
    expect(JSON.parse(audit.detail)).toMatchObject({
      fromCatalogVersion: LEGACY_PLATFORM_POLICY_CATALOG_VERSION,
      catalogVersion: CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
    });

    await expect(handlers['profile:switchSite']({ profileId: profile.id, siteId: 'missing-site' }))
      .rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    expect(profiles.get(profile.id)?.startupUrls).toEqual(['https://www.amazon.de/']);

    const edited = await handlers['profile:update']({
      id: profile.id, patch: { startupUrls: ['https://example.com/custom'] },
    });
    expect(edited.platformSiteId).toBeUndefined();
    expect(edited.platformPolicyVersion).toBeUndefined();
    expect(edited.name).toBe('site-switch');
    expect(edited.platformTag).toBe('amazon');
    expect(edited.fingerprint).toEqual(before);
  });

  it('新建环境默认直连并带本机备用，显式纯直连不会被默认值覆盖', async () => {
    const defaults = await handlers['profile:create']({ name: 'default-host-network' });
    expect(defaults.proxyId).toBeUndefined();
    expect(defaults.backupProxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(defaults.proxyFailover).toEqual({ enabled: true });

    const direct = await handlers['profile:create']({
      name: 'explicit-direct', proxyId: DIRECT_PROXY_ID, backupProxyId: '',
    });
    expect(direct.proxyId).toBeUndefined();
    expect(direct.backupProxyId).toBeUndefined();

    const updated = await handlers['profile:update']({
      id: defaults.id, patch: { proxyId: DIRECT_PROXY_ID },
    });
    expect(updated.proxyId).toBeUndefined();
    expect(updated.proxyUpstreamId).toBeUndefined();
    expect(updated.backupProxyId).toBe(LOCAL_BACKUP_PROXY_ID);
  });
});
