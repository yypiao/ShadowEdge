import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserProfile, ProfileBackupEnvelope } from '@shadowedge/core';
import {
  CURRENT_FINGERPRINT_INJECTION_VERSION,
  CURRENT_PLATFORM_POLICY_CATALOG_VERSION,
  LOCAL_BACKUP_PROXY_ID,
  LEGACY_PLATFORM_POLICY_CATALOG_VERSION,
} from '@shadowedge/core';
import { deriveKek, EnvelopeCrypto } from '@shadowedge/crypto';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel } from '@shadowedge/kernel';
import { importProfileBackup } from '../src/main/services/profile-backup.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

const PASSPHRASE = 'correct horse battery staple';

describe('环境备份加密与导入', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let proxies: ProxyRepository;
  let states: StorageStateRepository;
  let accounts: AccountRepository;
  let rpa: RpaRepository;
  let contents: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-backup-unit-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('77'.repeat(32));
    profiles = new ProfileRepository(handle);
    proxies = new ProxyRepository(handle, crypto);
    states = new StorageStateRepository(handle, crypto);
    accounts = new AccountRepository(handle, crypto);
    rpa = new RpaRepository(handle, crypto);
    const now = new Date().toISOString();
    const profile: BrowserProfile = {
      id: 'source-profile', orgId: 'local', name: 'source', kernel: 'chromium-patched',
      fingerprint: generateFingerprint({
        seed: 'backup-unit', catalogVersion: CURRENT_CATALOG_VERSION,
      }),
      proxyId: 'source-proxy', backupProxyId: 'backup-proxy', proxyFailover: { enabled: true }, ownerId: 'local-user', sharedWith: [],
      storage: { userDataDir: 'profiles/source-profile' },
      startupUrls: [], favorite: true, status: 'running', createdAt: now, updatedAt: now,
    };
    const payload = {
      // 旧备份仍带环境云同步字段；导入必须兼容读取但不得继续传播。
      profile: { ...profile, storage: { ...profile.storage, remoteRevision: 3, syncMode: 'auto' } },
      proxyResourceRoutes: [{
        profileId: 'source-profile', host: 'cdn.example.com', port: 443, scheme: 'https',
        mode: 'backup-only', source: 'learned', evidenceCount: 3,
        lastEvidenceAt: now, createdAt: now, updatedAt: now,
      }],
      proxies: [{
        id: 'source-proxy', orgId: 'local', label: 'proxy', protocol: 'http',
        host: '127.0.0.1', port: 8080, username: 'user', password: 'proxy-secret', tags: [],
      }, {
        id: 'backup-proxy', orgId: 'local', label: 'backup', protocol: 'socks5',
        host: '127.0.0.1', port: 1080, username: 'backup-user', password: 'backup-secret', tags: [],
      }],
      storageState: {
        cookies: [{
          name: 'session', value: 'cookie-secret', domain: '127.0.0.1', path: '/',
          expires: -1, httpOnly: true, secure: false, sameSite: 'Lax',
        }],
        origins: [{
          origin: 'http://127.0.0.1',
          localStorage: [{ name: 'token', value: 'local-secret' }],
          indexedDB: [{
            name: 'auth-db', version: 1,
            stores: [{
              name: 'sessions', autoIncrement: false, keyPath: 'id',
              records: [{ key: 'current', value: { token: 'indexed-secret' } }], indexes: [],
            }],
          }],
          opfs: [{ path: 'nested', type: 'directory' }, { path: 'nested/state.bin', type: 'file', base64: Buffer.from([0, 255, 1, 2]).toString('base64') }],
        }],
      },
    };
    const { kek, salt } = deriveKek(PASSPHRASE, 'backup-unit-salt', 100000);
    const envelope: ProfileBackupEnvelope = {
      format: 'shadowedge-profile-backup', version: 1,
      kdf: { name: 'PBKDF2-SHA256', iterations: 100000, salt },
      payload: new EnvelopeCrypto(kek).seal(JSON.stringify(payload), 'profile-backup'),
    };
    contents = JSON.stringify(envelope);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function deps() {
    return {
      profileRepo: profiles,
      proxyRepo: proxies,
      storageStateRepo: states,
      accountRepo: accounts,
      rpaRepo: rpa,
      kernel: new BrowserKernel(),
      profilesDir: join(dir, 'profiles'),
    };
  }

  function extendedBackupContents(): string {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as Record<string, unknown>;
    payload.storageState = {
      ...payload.storageState,
      openTabs: ['https://example.com/orders', 'https://example.com/orders'],
      sessionStorage: [{
        url: 'https://example.com/form', origin: 'https://example.com',
        items: [{ name: 'draft', value: 'session-secret' }],
      }],
    };
    payload.accounts = [{
      id: 'source-account', profileId: 'source-profile', label: 'shop', origin: 'https://example.com',
      username: 'Ada', usernameSelector: '#email', passwordSelector: '#password',
      password: 'account-secret', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      totp: { selector: '#otp', digits: 6, period: 30 },
      totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    }];
    payload.workflows = [{
      id: 'source-workflow', orgId: 'local', name: 'workflow', version: 1,
      graph: { entry: 'extract', nodes: { extract: { id: 'extract', kind: 'extract', params: { selector: '#result', key: 'result' } } } },
      createdBy: 'local-user', updatedAt: new Date().toISOString(),
    }];
    payload.schedules = [{
      schedule: {
        workflowId: 'source-workflow', profileIds: ['source-profile'], intervalMinutes: 15,
        enabled: true, nextRunAt: '2020-01-01T00:00:00.000Z', updatedAt: new Date().toISOString(),
      },
      inputs: { token: 'schedule-secret' },
    }];
    const extended = {
      ...envelope,
      payload: crypto.seal(JSON.stringify(payload), 'profile-backup'),
    };
    const extendedContents = JSON.stringify(extended);
    return extendedContents;
  }

  function backupWithProfile(patch: Partial<BrowserProfile>): string {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { profile: BrowserProfile };
    payload.profile = { ...payload.profile, ...patch };
    return JSON.stringify({
      ...envelope,
      payload: crypto.seal(JSON.stringify(payload), 'profile-backup'),
    });
  }

  it('密文不含敏感值，导入生成新 ID 并重映射代理', () => {
    expect(contents).not.toContain('proxy-secret');
    expect(contents).not.toContain('backup-secret');
    expect(contents).not.toContain('cookie-secret');
    expect(contents).not.toContain('local-secret');
    expect(contents).not.toContain('indexed-secret');
    const result = importProfileBackup(
      { ...deps(), defaultKernelVersion: '156.0.0.0' },
      { contents, passphrase: PASSPHRASE, name: 'imported' },
    );

    expect(result.indexedDbCount).toBe(1);
    expect(result.opfsFileCount).toBe(1);
    expect(result.profile.id).not.toBe('source-profile');
    expect(result.profile.status).toBe('idle');
    expect(result.profile.favorite).toBe(true);
    expect(profiles.get(result.profile.id)?.favorite).toBe(true);
    expect(result.profile.kernelVersion).toBe('156.0.0.0');
    expect(result.profile.kernelUpgradeSourceId).toBeUndefined();
    expect(result.profile.storage.userDataDir).toBe(join(dir, 'profiles', result.profile.id));
    expect(result.profile.storage).toEqual({ userDataDir: join(dir, 'profiles', result.profile.id) });
    expect(result.profile.proxyId).not.toBe('source-proxy');
    expect(proxies.reveal(result.profile.proxyId!)).toBe('proxy-secret');
    expect(result.profile.backupProxyId).not.toBe('backup-proxy');
    expect(result.profile.proxyFailover).toEqual({ enabled: true });
    expect(profiles.listProxyResourceRoutes(result.profile.id)).toEqual([
      expect.objectContaining({ profileId: result.profile.id, host: 'cdn.example.com', source: 'learned', evidenceCount: 3 }),
    ]);
    expect(proxies.reveal(result.profile.backupProxyId!)).toBe('backup-secret');
    expect(states.reveal(result.profile.id)?.origins[0]?.localStorage[0]?.value).toBe('local-secret');
  });

  it('旧备份缺少星标字段时按未星标导入', () => {
    const result = importProfileBackup(
      deps(),
      { contents: backupWithProfile({ favorite: undefined }), passphrase: PASSPHRASE },
    );
    expect(result.profile.favorite).toBe(false);
    expect(profiles.get(result.profile.id)?.favorite).toBe(false);
  });

  function backupWithPrimaryProxy(patch: Record<string, unknown>): string {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { proxies: Array<Record<string, unknown>> };
    payload.proxies[0] = { ...payload.proxies[0], ...patch };
    return JSON.stringify({ ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup') });
  }

  function backupWithIndependentUpstreams(legacy: boolean): string {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { profile: BrowserProfile; proxies: Array<Record<string, unknown>> };
    payload.proxies.push(
      {
        id: 'primary-upstream', orgId: 'local', label: 'primary upstream', protocol: 'http',
        host: '127.0.0.1', port: 7101, username: 'primary-upstream-user',
        password: 'primary-upstream-secret', tags: [],
      },
      {
        id: 'backup-upstream', orgId: 'local', label: 'backup upstream', protocol: 'socks5',
        host: '127.0.0.1', port: 7102, username: 'backup-upstream-user',
        password: 'backup-upstream-secret', tags: [],
      },
    );
    if (legacy) {
      payload.proxies[0] = { ...payload.proxies[0], upstreamId: 'primary-upstream' };
      payload.proxies[1] = { ...payload.proxies[1], upstreamId: 'backup-upstream' };
    } else {
      payload.profile = {
        ...payload.profile,
        proxyUpstreamId: 'primary-upstream', backupProxyUpstreamId: 'backup-upstream',
      };
    }
    return JSON.stringify({ ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup') });
  }

  it('新旧备份都保留主备独立环境前置，导入后节点不再绑定前置', () => {
    for (const legacy of [false, true]) {
      const result = importProfileBackup(deps(), {
        contents: backupWithIndependentUpstreams(legacy), passphrase: PASSPHRASE,
        name: legacy ? 'legacy-upstreams' : 'environment-upstreams',
      });
      const profile = result.profile;
      expect(profile.proxyUpstreamId).toBeDefined();
      expect(profile.backupProxyUpstreamId).toBeDefined();
      expect(profile.proxyUpstreamId).not.toBe('primary-upstream');
      expect(profile.backupProxyUpstreamId).not.toBe('backup-upstream');
      expect(profile.proxyUpstreamId).not.toBe(profile.backupProxyUpstreamId);
      expect(proxies.reveal(profile.proxyUpstreamId!)).toBe('primary-upstream-secret');
      expect(proxies.reveal(profile.backupProxyUpstreamId!)).toBe('backup-upstream-secret');
      for (const id of [profile.proxyId, profile.backupProxyId, profile.proxyUpstreamId, profile.backupProxyUpstreamId]) {
        expect(proxies.get(id!)?.upstreamId).toBeUndefined();
      }
    }
  });

  it('环境前置中的 Clash 节点备份仅保留引用并重新映射 ID', () => {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { profile: BrowserProfile; proxies: Array<Record<string, unknown>> };
    payload.proxies.push({
      id: 'clash-upstream', orgId: 'local', label: 'Clash · 日本 AWS', protocol: 'http',
      host: '127.0.0.1', port: 0, provider: 'clash-verge', externalRef: '日本 AWS',
      tags: ['clash-verge', 'ss'],
    });
    payload.profile.proxyUpstreamId = 'clash-upstream';
    const backup = JSON.stringify({
      ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup'),
    });
    expect(backup).not.toContain('日本 AWS');

    const result = importProfileBackup(deps(), { contents: backup, passphrase: PASSPHRASE });
    const upstream = proxies.get(result.profile.proxyUpstreamId!);
    expect(upstream).toMatchObject({
      provider: 'clash-verge', externalRef: '日本 AWS', host: '127.0.0.1', port: 0,
    });
    expect(upstream?.id).not.toBe('clash-upstream');
    expect(proxies.reveal(upstream!.id)).toBeUndefined();
  });

  it('多级主备链导入时保持顺序、重新映射全部节点并同步旧字段', () => {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { profile: BrowserProfile; proxies: Array<Record<string, unknown>> };
    for (const id of ['primary-entry', 'primary-middle', 'backup-entry']) {
      payload.proxies.push({
        id, orgId: 'local', label: id, protocol: 'http', host: '127.0.0.1',
        port: 7200, username: `${id}-user`, password: `${id}-secret`, tags: [],
      });
    }
    payload.profile.proxyUpstreamIds = ['primary-entry', 'primary-middle'];
    payload.profile.proxyUpstreamId = 'primary-middle';
    payload.profile.backupProxyUpstreamIds = ['backup-entry'];
    payload.profile.backupProxyUpstreamId = 'backup-entry';
    const multiHop = JSON.stringify({
      ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup'),
    });

    const result = importProfileBackup(deps(), { contents: multiHop, passphrase: PASSPHRASE });
    const primaryIds = result.profile.proxyUpstreamIds ?? [];
    const backupIds = result.profile.backupProxyUpstreamIds ?? [];
    expect(primaryIds).toHaveLength(2);
    expect(backupIds).toHaveLength(1);
    expect(primaryIds.every((id) => !id.startsWith('primary-'))).toBe(true);
    expect(result.profile.proxyUpstreamId).toBe(primaryIds.at(-1));
    expect(result.profile.backupProxyUpstreamId).toBe(backupIds[0]);
    expect(primaryIds.map((id) => proxies.reveal(id))).toEqual([
      'primary-entry-secret', 'primary-middle-secret',
    ]);
    expect(proxies.reveal(backupIds[0]!)).toBe('backup-entry-secret');
    expect(profiles.get(result.profile.id)?.proxyUpstreamIds).toEqual(primaryIds);
  });

  it('主备两条链可分别达到 8 个节点（含出口），不受旧代理总数 8 的限制', () => {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { profile: BrowserProfile; proxies: Array<Record<string, unknown>> };
    const primaryIds = Array.from({ length: 7 }, (_, index) => `primary-${index + 1}`);
    const backupIds = Array.from({ length: 7 }, (_, index) => `backup-${index + 1}`);
    for (const id of [...primaryIds, ...backupIds]) {
      payload.proxies.push({
        id, orgId: 'local', label: id, protocol: 'http', host: '127.0.0.1',
        port: 7300, tags: [],
      });
    }
    payload.profile.proxyUpstreamIds = primaryIds;
    payload.profile.proxyUpstreamId = primaryIds.at(-1);
    payload.profile.backupProxyUpstreamIds = backupIds;
    payload.profile.backupProxyUpstreamId = backupIds.at(-1);
    const backup = JSON.stringify({
      ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup'),
    });

    const result = importProfileBackup(deps(), { contents: backup, passphrase: PASSPHRASE });
    expect(result.profile.proxyUpstreamIds).toHaveLength(7);
    expect(result.profile.backupProxyUpstreamIds).toHaveLength(7);
    expect(result.profile.proxyUpstreamId).toBe(result.profile.proxyUpstreamIds?.at(-1));
    expect(result.profile.backupProxyUpstreamId).toBe(result.profile.backupProxyUpstreamIds?.at(-1));
    expect(proxies.list()).toHaveLength(16);
  });

  it('Clash 节点备份只携带节点引用并在导入后重新映射 ID', () => {
    const clash = backupWithPrimaryProxy({
      protocol: 'http', host: '127.0.0.1', port: 0, provider: 'clash-verge',
      externalRef: '美国洛杉矶', username: undefined, password: undefined, upstreamId: undefined,
    });
    const result = importProfileBackup(deps(), { contents: clash, passphrase: PASSPHRASE });
    const imported = proxies.get(result.profile.proxyId!);
    expect(imported).toMatchObject({
      provider: 'clash-verge', externalRef: '美国洛杉矶', host: '127.0.0.1', port: 0,
    });
    expect(imported?.id).not.toBe('source-proxy');
    expect(proxies.reveal(imported!.id)).toBeUndefined();
  });

  it('拒绝带上游链的 Clash 节点备份', () => {
    const invalid = backupWithPrimaryProxy({
      protocol: 'http', host: '127.0.0.1', port: 0, provider: 'clash-verge',
      externalRef: '美国洛杉矶', upstreamId: 'backup-proxy',
    });
    expect(() => importProfileBackup(deps(), { contents: invalid, passphrase: PASSPHRASE }))
      .toThrowError(expect.objectContaining({ code: 'E_BACKUP_INVALID' }));
    expect(profiles.list()).toEqual([]);
    expect(proxies.list()).toEqual([]);
  });

  it('内置本地备用代理解密导入后保留，不重映射成凭据', () => {
    const local = backupWithProfile({ backupProxyId: LOCAL_BACKUP_PROXY_ID });
    const result = importProfileBackup(deps(), { contents: local, passphrase: PASSPHRASE });
    expect(result.profile.backupProxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(proxies.get(LOCAL_BACKUP_PROXY_ID)).toBeUndefined();
    expect(result.profile.proxyFailover).toEqual({ enabled: true });
  });

  it('本地主代理与本地前置在备份导入后保留内置 ID', () => {
    const local = backupWithProfile({
      proxyId: LOCAL_BACKUP_PROXY_ID,
      proxyUpstreamId: 'source-proxy',
      backupProxyUpstreamId: LOCAL_BACKUP_PROXY_ID,
    });
    const result = importProfileBackup(deps(), { contents: local, passphrase: PASSPHRASE });
    expect(result.profile.proxyId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(result.profile.proxyUpstreamId).not.toBe('source-proxy');
    expect(result.profile.proxyUpstreamId).toBeDefined();
    expect(result.profile.backupProxyUpstreamId).toBe(LOCAL_BACKUP_PROXY_ID);
    expect(proxies.get(LOCAL_BACKUP_PROXY_ID)).toBeUndefined();
  });

  it('拒绝主备相同或引用缺失备用代理的备份', () => {
    const same = backupWithProfile({ backupProxyId: 'source-proxy' });
    expect(() => importProfileBackup(deps(), { contents: same, passphrase: PASSPHRASE }))
      .toThrowError(expect.objectContaining({ code: 'E_BACKUP_INVALID' }));
    const missing = backupWithProfile({ backupProxyId: 'missing-backup' });
    expect(() => importProfileBackup(deps(), { contents: missing, passphrase: PASSPHRASE }))
      .toThrowError(expect.objectContaining({ code: 'E_BACKUP_INVALID' }));
    expect(profiles.list()).toEqual([]);
    expect(proxies.list()).toEqual([]);
  });

  it('旧备份缺少策略版本时固定到导入时目录，已有历史版本原样保留', () => {
    const legacyInput = backupWithProfile({
      platformTag: 'amazon', platformSiteId: 'amazon-us', platformPolicyVersion: undefined,
    });
    const importedLegacy = importProfileBackup(deps(), { contents: legacyInput, passphrase: PASSPHRASE });
    expect(importedLegacy.profile.platformPolicyVersion).toBe(CURRENT_PLATFORM_POLICY_CATALOG_VERSION);
    profiles.delete(importedLegacy.profile.id);

    const pinnedInput = backupWithProfile({
      platformTag: 'amazon', platformSiteId: 'amazon-us',
      platformPolicyVersion: LEGACY_PLATFORM_POLICY_CATALOG_VERSION,
    });
    const importedPinned = importProfileBackup(deps(), { contents: pinnedInput, passphrase: PASSPHRASE });
    expect(importedPinned.profile.platformPolicyVersion).toBe(LEGACY_PLATFORM_POLICY_CATALOG_VERSION);
    expect(profiles.get(importedPinned.profile.id)?.platformPolicyVersion)
      .toBe(LEGACY_PLATFORM_POLICY_CATALOG_VERSION);
  });

  it('旧备份缺少注入版本时明确归为 v1，未知版本拒绝导入', () => {
    const legacy = importProfileBackup(deps(), {
      contents: backupWithProfile({ injectionVersion: undefined }),
      passphrase: PASSPHRASE,
    });
    expect(legacy.profile.injectionVersion).toBe(CURRENT_FINGERPRINT_INJECTION_VERSION);
    expect(profiles.get(legacy.profile.id)?.injectionVersion).toBe('v1');
    profiles.delete(legacy.profile.id);

    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { profile: { injectionVersion?: string } };
    payload.profile.injectionVersion = 'future-v9';
    const invalid = { ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup') };
    expect(() => importProfileBackup(deps(), {
      contents: JSON.stringify(invalid), passphrase: PASSPHRASE,
    })).toThrowError(expect.objectContaining({ code: 'E_BACKUP_INVALID' }));
  });

  it('未知策略版本拒绝导入，不能静默回退到当前目录', () => {
    const invalid = backupWithProfile({
      platformTag: 'amazon', platformSiteId: 'amazon-us', platformPolicyVersion: '2099-01-01.1',
    });
    expect(() => importProfileBackup(deps(), { contents: invalid, passphrase: PASSPHRASE }))
      .toThrowError(expect.objectContaining({ code: 'E_PROFILE_INVALID' }));
    expect(profiles.list()).toEqual([]);
    expect(proxies.list()).toEqual([]);
  });

  it('扩展备份恢复 SessionStorage、账号、工作流和停用的调度输入', () => {
    const extendedContents = extendedBackupContents();
    expect(extendedContents).not.toContain('session-secret');
    expect(extendedContents).not.toContain('account-secret');
    expect(extendedContents).not.toContain('schedule-secret');

    const result = importProfileBackup(deps(), { contents: extendedContents, passphrase: PASSPHRASE });
    expect(states.reveal(result.profile.id)?.sessionStorage?.[0]?.items[0]?.value).toBe('session-secret');
    expect(states.reveal(result.profile.id)?.openTabs).toEqual([
      'https://example.com/orders', 'https://example.com/orders',
    ]);
    const restoredAccounts = accounts.list(result.profile.id);
    expect(restoredAccounts).toHaveLength(1);
    expect(accounts.reveal(restoredAccounts[0]!.id).password).toBe('account-secret');
    expect(restoredAccounts[0]!.totp).toEqual({ selector: '#otp', digits: 6, period: 30 });
    expect(accounts.reveal(restoredAccounts[0]!.id).totpSecret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const workflows = rpa.listWorkflows();
    expect(workflows).toHaveLength(1);
    expect(workflows[0]!.id).not.toBe('source-workflow');
    const schedules = rpa.listSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      workflowId: workflows[0]!.id, profileIds: [result.profile.id], intervalMinutes: 15, enabled: false,
    });
    expect(rpa.getScheduleInputs(workflows[0]!.id)).toEqual({ token: 'schedule-secret' });
  });

  it('拒绝入口不存在的工作流，而不是只调用校验器后默认接受', () => {
    const envelope = JSON.parse(extendedBackupContents()) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { workflows: Array<{ graph: unknown }> };
    payload.workflows[0]!.graph = { entry: 'missing', nodes: {} };
    const invalid = { ...envelope, payload: crypto.seal(JSON.stringify(payload), 'profile-backup') };
    expect(() => importProfileBackup(deps(), {
      contents: JSON.stringify(invalid), passphrase: PASSPHRASE,
    })).toThrowError(expect.objectContaining({ code: 'E_BACKUP_INVALID' }));
    expect(profiles.list()).toEqual([]);
    expect(rpa.listWorkflows()).toEqual([]);
  });

  it('最后的调度写入失败时账号、工作流、状态和代理也全部回滚', () => {
    vi.spyOn(rpa, 'saveSchedule').mockImplementationOnce(() => { throw new Error('injected schedule failure'); });
    expect(() => importProfileBackup(deps(), {
      contents: extendedBackupContents(), passphrase: PASSPHRASE,
    })).toThrowError(expect.objectContaining({ code: 'E_STORAGE_STATE_FAILED' }));
    expect(profiles.list()).toEqual([]);
    expect(proxies.list()).toEqual([]);
    expect(accounts.list('source-profile')).toEqual([]);
    expect(rpa.listWorkflows()).toEqual([]);
    expect(rpa.listSchedules()).toEqual([]);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_states').get()).toEqual({ count: 0 });
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM account_credentials').get()).toEqual({ count: 0 });
  });

  it('拒绝路径穿越和非规范 base64 的 OPFS 载荷', () => {
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const { kek } = deriveKek(PASSPHRASE, envelope.kdf.salt, envelope.kdf.iterations);
    const crypto = new EnvelopeCrypto(kek);
    const payload = JSON.parse(crypto.unseal(
      envelope.payload.ciphertext, envelope.payload.wrappedKey, envelope.payload.iv, 'profile-backup',
    )) as { storageState: { origins: Array<{ opfs?: unknown }> } };
    payload.storageState.origins[0]!.opfs = [{ path: '../escape', type: 'file', base64: 'AA==' }];
    const invalid = {
      ...envelope,
      payload: crypto.seal(JSON.stringify(payload), 'profile-backup'),
    };
    expect(() => importProfileBackup(deps(), { contents: JSON.stringify(invalid), passphrase: PASSPHRASE }))
      .toThrowError(expect.objectContaining({ code: 'E_BACKUP_INVALID' }));
    expect(profiles.list()).toEqual([]);
  });

  it('状态写入中途失败时环境、代理和快照全部回滚', () => {
    vi.spyOn(states, 'save').mockImplementationOnce(() => { throw new Error('injected write failure'); });
    expect(() => importProfileBackup(deps(), { contents, passphrase: PASSPHRASE })).toThrowError(
      expect.objectContaining({ code: 'E_STORAGE_STATE_FAILED' }),
    );
    expect(profiles.list()).toEqual([]);
    expect(proxies.list()).toEqual([]);
    expect(handle.db.prepare('SELECT COUNT(*) AS count FROM profile_storage_states').get()).toEqual({ count: 0 });
  });

  it('错误口令和密文篡改均拒绝且不创建环境', () => {
    expect(() => importProfileBackup(deps(), {
      contents,
      passphrase: 'definitely wrong passphrase',
    })).toThrowError(expect.objectContaining({ code: 'E_CRYPTO_UNSEAL_FAILED' }));
    const envelope = JSON.parse(contents) as ProfileBackupEnvelope;
    const ciphertext = Buffer.from(envelope.payload.ciphertext, 'base64');
    ciphertext[0]! ^= 1;
    envelope.payload.ciphertext = ciphertext.toString('base64');
    expect(() => importProfileBackup(deps(), {
      contents: JSON.stringify(envelope),
      passphrase: PASSPHRASE,
    })).toThrowError(expect.objectContaining({ code: 'E_CRYPTO_UNSEAL_FAILED' }));
    expect(profiles.list()).toEqual([]);
  });
});
