import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
  createConsoleLogger,
  LEGACY_PLATFORM_POLICY_CATALOG_VERSION,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';

describe('批量环境生命周期', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let kernel: BrowserKernel;
  let handlers: Handlers;
  let proxyChecks: number;
  const closed: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-batch-'));
    handle = openDatabase(':memory:');
    profiles = new ProfileRepository(handle);
    const driver: KernelDriver = {
      name: 'deterministic-test-kernel',
      launch: async ({ profile }) => ({
        profileId: profile.id,
        pid: 1000,
        startedAt: new Date().toISOString(),
        onExit: () => undefined,
        close: async () => {
          closed.push(profile.id);
        },
      }),
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    const crypto = new EnvelopeCrypto('44'.repeat(32));
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'profile-batch' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, crypto),
      accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: new StorageStateRepository(handle, crypto),
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      kernel,
      rpaArtifactsDir: join(dir, 'artifacts'),
      profilesDir: join(dir, 'profiles'),
      probeProxyHealth: async (proxyId) => {
        proxyChecks += 1;
        return {
          proxyId, checkedAt: new Date().toISOString(), reachable: true, exitIp: '203.0.113.20',
          geo: { country: 'Singapore', countryCode: 'SG', timezone: 'Asia/Singapore' },
        };
      },
    });
    proxyChecks = 0;
  });

  afterEach(async () => {
    for (const id of await kernel.listRunning()) await kernel.close(id);
    handle.close();
    rmSync(dir, { recursive: true, force: true });
    closed.length = 0;
  });

  it('创建、启动、停止均保留输入顺序，单项失败不影响后续项', async () => {
    const created = await handlers['profile:createMany']({
      items: [
        { name: 'batch-a', fingerprintSeed: 'batch-a' },
        { name: 'bad-proxy', proxyId: 'missing-proxy' },
        { name: 'batch-b', fingerprintSeed: 'batch-b' },
      ],
    });
    expect(created.map((result) => result.ok)).toEqual([true, false, true]);
    expect(created[1]).toMatchObject({
      ok: false,
      error: { code: 'E_PROXY_NOT_FOUND', retryable: false },
    });
    const first = created[0]!;
    const second = created[2]!;
    if (!first.ok || !second.ok) throw new Error('有效环境应创建成功');
    expect(profiles.list().map((profile) => profile.id)).toEqual([
      first.value.id,
      second.value.id,
    ]);

    const launched = await handlers['profile:launchMany']({
      items: [
        { profileId: first.value.id },
        { profileId: 'missing-profile' },
        { profileId: second.value.id },
      ],
    });
    expect(launched.map((result) => result.ok)).toEqual([true, false, true]);
    expect(launched[1]).toMatchObject({
      ok: false,
      error: { code: 'E_PROFILE_NOT_FOUND' },
    });
    expect((await kernel.listRunning()).sort()).toEqual(
      [first.value.id, second.value.id].sort(),
    );
    expect(profiles.get(first.value.id)?.status).toBe('running');
    expect(profiles.get(second.value.id)?.status).toBe('running');
    expect(profiles.list().map((profile) => profile.id)).toEqual([
      first.value.id,
      second.value.id,
    ]);

    const closeResults = await handlers['profile:closeMany']({
      profileIds: [first.value.id, 'missing-profile', second.value.id],
    });
    expect(closeResults.map((result) => result.ok)).toEqual([true, false, true]);
    expect(closeResults[1]).toMatchObject({
      ok: false,
      error: { code: 'E_PROFILE_NOT_FOUND' },
    });
    expect(closed).toEqual([first.value.id, second.value.id]);
    expect(await kernel.listRunning()).toEqual([]);
    expect(profiles.get(first.value.id)?.status).toBe('idle');
    expect(profiles.get(second.value.id)?.status).toBe('idle');
  });

  it('批量整理分组与标签，保留逐项结果并支持移出分组', async () => {
    const group = await handlers['profileGroup:save']({ name: '重点店铺' });
    const first = await handlers['profile:create']({
      name: 'organize-a', tags: ['旧标签', 'Amazon'], fingerprintSeed: 'organize-a',
    });
    const second = await handlers['profile:create']({
      name: 'organize-b', tags: ['旧标签'], fingerprintSeed: 'organize-b',
    });
    const results = await handlers['profile:updateMany']({
      profileIds: [first.id, 'missing-profile', second.id],
      groupId: group.id,
      addTags: ['重点', 'amazon'],
      removeTags: ['旧标签'],
    });
    expect(results.map((result) => result.ok)).toEqual([true, false, true]);
    expect(results[1]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_NOT_FOUND' } });
    expect(profiles.get(first.id)).toMatchObject({ groupId: group.id, tags: ['Amazon', '重点'] });
    expect(profiles.get(second.id)).toMatchObject({ groupId: group.id, tags: ['重点', 'amazon'] });

    const cleared = await handlers['profile:updateMany']({
      profileIds: [first.id, second.id], groupId: null, removeTags: ['AMAZON'],
    });
    expect(cleared.every((result) => result.ok)).toBe(true);
    expect(profiles.get(first.id)).toMatchObject({ groupId: undefined, tags: ['重点'] });
    expect(profiles.get(second.id)).toMatchObject({ groupId: undefined, tags: ['重点'] });
  });

  it('批量标签超限只影响对应环境，空修改直接拒绝', async () => {
    const first = await handlers['profile:create']({
      name: 'tag-limit-a', tags: Array.from({ length: 20 }, (_, index) => `标签${index}`),
    });
    const second = await handlers['profile:create']({ name: 'tag-limit-b', tags: ['重点'] });
    const results = await handlers['profile:updateMany']({
      profileIds: [first.id, second.id], addTags: ['新标签'],
    });
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_INVALID' } });
    expect(profiles.get(first.id)?.tags).toHaveLength(20);
    expect(profiles.get(second.id)?.tags).toEqual(['重点', '新标签']);
    const replaced = await handlers['profile:updateMany']({
      profileIds: [first.id], addTags: ['新标签'], removeTags: ['标签0'],
    });
    expect(replaced[0]).toMatchObject({ ok: true });
    expect(profiles.get(first.id)?.tags).toHaveLength(20);
    expect(profiles.get(first.id)?.tags).toContain('新标签');
    expect(profiles.get(first.id)?.tags).not.toContain('标签0');
    await expect(handlers['profile:updateMany']({ profileIds: [first.id] })).rejects.toMatchObject({
      code: 'E_PROFILE_INVALID',
    });
  });

  it('批量追加、替换和清空启动页，追加保留站点关联且非法 URL 不覆盖原值', async () => {
    const linked = await handlers['profile:create']({
      name: 'startup-linked', fingerprintSeed: 'startup-linked',
      platformTag: 'amazon', platformSiteId: 'amazon-us',
      startupUrls: ['https://example.com/custom'],
    });
    const plain = await handlers['profile:create']({
      name: 'startup-plain', fingerprintSeed: 'startup-plain',
      startupUrls: ['https://plain.example/home'],
    });
    const linkedBefore = profiles.get(linked.id);
    expect(linkedBefore?.startupUrls).toEqual([
      'https://www.amazon.com/', 'https://example.com/custom',
    ]);

    const appended = await handlers['profile:updateMany']({
      profileIds: [linked.id, plain.id],
      addStartupUrls: ['https://example.com/custom', 'https://added.example/docs'],
    });
    expect(appended.every((result) => result.ok)).toBe(true);
    expect(profiles.get(linked.id)?.startupUrls).toEqual([
      ...linkedBefore!.startupUrls, 'https://added.example/docs',
    ]);
    expect(profiles.get(linked.id)).toMatchObject({
      platformTag: 'amazon',
      platformSiteId: 'amazon-us',
      platformPolicyVersion: linkedBefore!.platformPolicyVersion,
    });
    expect(profiles.get(plain.id)?.startupUrls).toEqual([
      'https://plain.example/home', 'https://example.com/custom', 'https://added.example/docs',
    ]);

    const replaced = await handlers['profile:updateMany']({
      profileIds: [linked.id, plain.id],
      startupUrls: ['https://replaced.example/start'],
    });
    expect(replaced.every((result) => result.ok)).toBe(true);
    for (const id of [linked.id, plain.id]) {
      expect(profiles.get(id)?.startupUrls).toEqual(['https://replaced.example/start']);
    }
    expect(profiles.get(linked.id)).toMatchObject({ platformTag: 'amazon' });
    expect(profiles.get(linked.id)?.platformSiteId).toBeUndefined();
    expect(profiles.get(linked.id)?.platformPolicyVersion).toBeUndefined();

    const invalid = await handlers['profile:updateMany']({
      profileIds: [plain.id], startupUrls: ['file:///etc/passwd'],
    });
    expect(invalid[0]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_INVALID' } });
    expect(profiles.get(plain.id)?.startupUrls).toEqual(['https://replaced.example/start']);

    const cleared = await handlers['profile:updateMany']({
      profileIds: [plain.id], startupUrls: [],
    });
    expect(cleared[0]).toMatchObject({ ok: true });
    expect(profiles.get(plain.id)?.startupUrls).toEqual([]);
    await expect(handlers['profile:updateMany']({
      profileIds: [plain.id], startupUrls: [], addStartupUrls: ['https://added.example/docs'],
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
  });

  it('追加启动页超过 20 个时只失败对应环境，不影响其他环境', async () => {
    const fullUrls = Array.from({ length: 20 }, (_, index) => `https://full.example/${index}`);
    const full = await handlers['profile:create']({
      name: 'startup-full', fingerprintSeed: 'startup-full', startupUrls: fullUrls,
    });
    const room = await handlers['profile:create']({
      name: 'startup-room', fingerprintSeed: 'startup-room',
      startupUrls: ['https://room.example/home'],
    });

    const results = await handlers['profile:updateMany']({
      profileIds: [full.id, room.id], addStartupUrls: ['https://added.example/new'],
    });
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_INVALID' } });
    expect(profiles.get(full.id)?.startupUrls).toEqual(fullUrls);
    expect(profiles.get(room.id)?.startupUrls).toEqual([
      'https://room.example/home', 'https://added.example/new',
    ]);
  });

  it('批量修改完整代理链路与故障切换，清除空线路且不改写指纹地理', async () => {
    for (const id of [
      'old-primary', 'old-primary-upstream', 'old-backup', 'old-backup-upstream',
      'new-primary', 'new-primary-upstream', 'new-backup', 'new-backup-upstream',
    ]) {
      await handlers['proxy:upsert']({
        id, orgId: 'local', label: id, protocol: 'http', host: '127.0.0.1', port: 8080, tags: [],
      });
    }
    const first = await handlers['profile:create']({
      name: 'proxy-route-a', fingerprintSeed: 'proxy-route-a',
      proxyId: 'old-primary', proxyUpstreamId: 'old-primary-upstream',
      backupProxyId: 'old-backup', backupProxyUpstreamId: 'old-backup-upstream',
      proxyFailover: { enabled: true },
    });
    const second = await handlers['profile:create']({
      name: 'proxy-route-b', fingerprintSeed: 'proxy-route-b',
    });
    const fingerprints = [first, second].map((profile) => profile.fingerprint);
    proxyChecks = 0;

    const results = await handlers['profile:updateMany']({
      profileIds: [first.id, second.id],
      proxyId: 'new-primary',
      proxyUpstreamId: 'new-primary-upstream',
      backupProxyId: 'new-backup',
      backupProxyUpstreamId: 'new-backup-upstream',
      proxyFailover: { enabled: false },
    });
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(proxyChecks).toBe(0);
    for (const id of [first.id, second.id]) {
      expect(profiles.get(id)).toMatchObject({
        proxyId: 'new-primary',
        proxyUpstreamId: 'new-primary-upstream',
        backupProxyId: 'new-backup',
        backupProxyUpstreamId: 'new-backup-upstream',
        proxyFailover: { enabled: false },
      });
    }
    expect([first.id, second.id].map((id) => profiles.get(id)?.fingerprint))
      .toEqual(fingerprints);

    const cleared = await handlers['profile:updateMany']({
      profileIds: [first.id],
      proxyId: null,
      proxyUpstreamId: null,
      backupProxyId: null,
      backupProxyUpstreamId: null,
      proxyFailover: { enabled: true },
    });
    expect(cleared[0]).toMatchObject({ ok: true });
    expect(profiles.get(first.id)?.proxyId).toBeUndefined();
    expect(profiles.get(first.id)?.proxyUpstreamId).toBeUndefined();
    expect(profiles.get(first.id)?.backupProxyId).toBeUndefined();
    expect(profiles.get(first.id)?.backupProxyUpstreamId).toBeUndefined();
    expect(profiles.get(first.id)?.proxyFailover).toBeUndefined();
  });

  it('主备或前置冲突只拒绝对应环境，不保存部分配置，也不中断其他环境', async () => {
    for (const id of ['target-primary', 'old-primary', 'safe-backup']) {
      await handlers['proxy:upsert']({
        id, orgId: 'local', label: id, protocol: 'http', host: '127.0.0.1', port: 8080, tags: [],
      });
    }
    const sameBackup = await handlers['profile:create']({
      name: 'same-backup', backupProxyId: 'target-primary',
    });
    const sameUpstream = await handlers['profile:create']({
      name: 'same-upstream', proxyId: 'old-primary', proxyUpstreamId: 'target-primary',
    });
    const valid = await handlers['profile:create']({
      name: 'valid-route', backupProxyId: 'safe-backup',
    });

    const results = await handlers['profile:updateMany']({
      profileIds: [sameBackup.id, sameUpstream.id, 'missing-profile', valid.id],
      proxyId: 'target-primary',
    });
    expect(results.map((result) => result.ok)).toEqual([false, false, false, true]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_INVALID' } });
    expect(results[1]).toMatchObject({ ok: false, error: { code: 'E_PROXY_INVALID' } });
    expect(results[2]).toMatchObject({ ok: false, error: { code: 'E_PROFILE_NOT_FOUND' } });
    expect(profiles.get(sameBackup.id)?.proxyId).toBeUndefined();
    expect(profiles.get(sameBackup.id)?.backupProxyId).toBe('target-primary');
    expect(profiles.get(sameUpstream.id)?.proxyId).toBe('old-primary');
    expect(profiles.get(sameUpstream.id)?.proxyUpstreamId).toBe('target-primary');
    expect(profiles.get(valid.id)?.proxyId).toBe('target-primary');

    const resolved = await handlers['profile:updateMany']({
      profileIds: [sameBackup.id], proxyId: 'target-primary', backupProxyId: null,
    });
    expect(resolved[0]).toMatchObject({ ok: true });
    expect(profiles.get(sameBackup.id)?.proxyId).toBe('target-primary');
    expect(profiles.get(sameBackup.id)?.backupProxyId).toBeUndefined();
  });

  it('运行中环境只保存批量线路配置，不自动停止或重启', async () => {
    await handlers['proxy:upsert']({
      id: 'running-target', orgId: 'local', label: 'running-target',
      protocol: 'http', host: '127.0.0.1', port: 8080, tags: [],
    });
    const profile = await handlers['profile:create']({ name: 'running-batch-route' });
    await handlers['profile:launch']({ profileId: profile.id });
    expect(profiles.get(profile.id)?.status).toBe('running');

    const results = await handlers['profile:updateMany']({
      profileIds: [profile.id], proxyId: 'running-target', proxyFailover: { enabled: true },
    });
    expect(results[0]).toMatchObject({ ok: true });
    expect(await kernel.listRunning()).toContain(profile.id);
    expect(profiles.get(profile.id)).toMatchObject({ status: 'running', proxyId: 'running-target' });
    expect(closed).toEqual([]);
  });

  it('批量绑定、解绑、设置和清除平台站点，不改启动页、指纹或登录态语义', async () => {
    const linked = await handlers['profile:create']({
      name: 'platform-linked', fingerprintSeed: 'platform-linked',
      platformTag: 'amazon', platformSiteId: 'amazon-us',
      startupUrls: ['https://example.com/keep'],
    });
    const plain = await handlers['profile:create']({
      name: 'platform-plain', fingerprintSeed: 'platform-plain',
      startupUrls: ['https://plain.example/home'],
    });
    const linkedBefore = profiles.get(linked.id);
    if (!linkedBefore) throw new Error('测试环境应存在');
    profiles.save({ ...linkedBefore, platformPolicyVersion: LEGACY_PLATFORM_POLICY_CATALOG_VERSION });
    const fingerprints = [linked.id, plain.id].map((id) => profiles.get(id)?.fingerprint);

    const bound = await handlers['profile:updateMany']({
      profileIds: [linked.id, plain.id],
      platform: { action: 'setSite', siteId: 'amazon-de' },
    });
    expect(bound.every((result) => result.ok)).toBe(true);
    for (const id of [linked.id, plain.id]) {
      expect(profiles.get(id)).toMatchObject({
        platformTag: 'amazon',
        platformSiteId: 'amazon-de',
        platformPolicyVersion: CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
      });
    }
    expect(profiles.get(linked.id)?.startupUrls).toEqual(linkedBefore.startupUrls);
    expect(profiles.get(plain.id)?.startupUrls).toEqual(['https://plain.example/home']);
    expect([linked.id, plain.id].map((id) => profiles.get(id)?.fingerprint)).toEqual(fingerprints);

    const replaced = await handlers['profile:updateMany']({
      profileIds: [linked.id],
      platform: { action: 'setSite', siteId: 'amazon-ca' },
      startupUrls: ['https://replaced.example/start'],
    });
    expect(replaced[0]).toMatchObject({ ok: true });
    expect(profiles.get(linked.id)).toMatchObject({
      platformSiteId: 'amazon-ca',
      platformPolicyVersion: CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
      startupUrls: ['https://replaced.example/start'],
    });

    const detached = await handlers['profile:updateMany']({
      profileIds: [linked.id, plain.id], platform: { action: 'detachSite' },
    });
    expect(detached.every((result) => result.ok)).toBe(true);
    for (const id of [linked.id, plain.id]) {
      expect(profiles.get(id)?.platformTag).toBe('amazon');
      expect(profiles.get(id)?.platformSiteId).toBeUndefined();
      expect(profiles.get(id)?.platformPolicyVersion).toBeUndefined();
    }

    const tagged = await handlers['profile:updateMany']({
      profileIds: [linked.id], platform: { action: 'setTag', platformTag: 'facebook' },
    });
    expect(tagged[0]).toMatchObject({ ok: true });
    expect(profiles.get(linked.id)?.platformTag).toBe('facebook');
    expect(profiles.get(linked.id)?.platformSiteId).toBeUndefined();

    const singleCleared = await handlers['profile:update']({
      id: linked.id, patch: { platformTag: null },
    });
    expect(singleCleared.platformTag).toBeUndefined();
    expect(singleCleared.platformSiteId).toBeUndefined();

    const cleared = await handlers['profile:updateMany']({
      profileIds: [linked.id, plain.id], platform: { action: 'clear' },
    });
    expect(cleared.every((result) => result.ok)).toBe(true);
    for (const id of [linked.id, plain.id]) {
      expect(profiles.get(id)?.platformTag).toBeUndefined();
      expect(profiles.get(id)?.platformSiteId).toBeUndefined();
      expect(profiles.get(id)?.platformPolicyVersion).toBeUndefined();
    }

    await expect(handlers['profile:updateMany']({
      profileIds: [plain.id], platform: { action: 'setSite', siteId: 'missing-site' },
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    await expect(handlers['profile:updateMany']({
      profileIds: [plain.id], platform: { action: 'setTag', platformTag: '   ' },
    })).rejects.toMatchObject({ code: 'E_PROFILE_INVALID' });
    expect(profiles.get(plain.id)?.platformTag).toBeUndefined();
  });
});
