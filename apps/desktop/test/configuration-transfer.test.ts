import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserProfile, ConfigurationResourcePayload } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { ConfigurationTransfer } from '../src/main/services/configuration-transfer.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';

const KEK = '66'.repeat(32);
const PASSWORD = 'sync-password-secret';
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const PASSKEY_PRIVATE_KEY = 'local-backup-passkey-private-key';

function makeProfile(): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id: 'sync-totp-profile', orgId: 'local', name: 'sync-totp-profile', tags: [],
    kernel: 'chromium-patched', fingerprint: generateFingerprint({ seed: 'sync-totp-profile' }),
    ownerId: 'local', sharedWith: [],
    storage: { userDataDir: 'profiles/sync-totp' },
    startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
  };
}

describe('个人配置资源的账号二步验证往返', () => {
  let dir: string;
  let source: ShadowEdgeDb;
  let target: ShadowEdgeDb | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-configuration-transfer-'));
    source = openDatabase(':memory:');
    // 每个用例独立的 target，避免 afterEach 复用上一个用例已关闭的句柄
    target = undefined;
  });

  afterEach(() => {
    source.close();
    target?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('配置恢复后保留 TOTP 设置和可用密钥，数据库仍只保存密文', () => {
    const crypto = new EnvelopeCrypto(KEK);
    const profiles = new ProfileRepository(source);
    const accounts = new AccountRepository(source, crypto);
    profiles.save(makeProfile());
    const account = accounts.upsert({
      profileId: 'sync-totp-profile', label: 'Shop', origin: 'https://example.com', username: 'alice',
      usernameSelector: '#email', passwordSelector: '#password', password: PASSWORD,
      totp: { selector: '#otp', digits: 8, period: 30 }, totpSecret: TOTP_SECRET,
    });
    const passkey = accounts.passkeys.create(account, {
      credentialId: 'backup-credential-id', isResidentCredential: true, rpId: 'example.com',
      privateKey: PASSKEY_PRIVATE_KEY, userHandle: 'backup-user-handle', signCount: 7,
      userName: 'alice', userDisplayName: 'Alice', backupEligibility: false, backupState: false,
    });
    const transfer = new ConfigurationTransfer({
      db: source, profileRepo: profiles, proxyRepo: new ProxyRepository(source, crypto), accountRepo: accounts,
      groupRepo: new GroupRepository(source), rpaRepo: new RpaRepository(source, crypto),
      profilesDir: join(dir, 'source-profiles'), localWorkspaceId: 'source-workspace',
    });
    expect(transfer.list()).toHaveLength(2);
    expect(transfer.list().some((resource) => resource.resourceType === 'passkey-credential')).toBe(false);
    const resources = transfer.listForBackup();
    expect(resources).toHaveLength(3);

    target = openDatabase(':memory:');
    const targetCrypto = new EnvelopeCrypto(KEK);
    const targetAccounts = new AccountRepository(target, targetCrypto);
    const restored = new ConfigurationTransfer({
      db: target, profileRepo: new ProfileRepository(target), proxyRepo: new ProxyRepository(target, targetCrypto),
      accountRepo: targetAccounts, groupRepo: new GroupRepository(target), rpaRepo: new RpaRepository(target, targetCrypto),
      profilesDir: join(dir, 'target-profiles'), localWorkspaceId: 'target-workspace',
    });
    restored.replaceAll(resources);

    const credentials = targetAccounts.list('sync-totp-profile');
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.totp).toEqual({ selector: '#otp', digits: 8, period: 30 });
    expect(targetAccounts.reveal(credentials[0]!.id)).toMatchObject({ password: PASSWORD, totpSecret: TOTP_SECRET });
    const raw = target.db.prepare('SELECT * FROM account_credentials').get();
    expect(JSON.stringify(raw)).not.toContain(PASSWORD);
    expect(JSON.stringify(raw)).not.toContain(TOTP_SECRET);
    expect(targetAccounts.passkeys.list(credentials[0]!.id)).toEqual([passkey]);
    expect(targetAccounts.passkeys.reveal(passkey.id)).toMatchObject({
      privateKey: PASSKEY_PRIVATE_KEY, userHandle: 'backup-user-handle', signCount: 7,
    });
    const rawPasskey = target.db.prepare('SELECT * FROM passkey_credentials').get();
    expect(JSON.stringify(rawPasskey)).not.toContain(PASSKEY_PRIVATE_KEY);
    expect(JSON.stringify(rawPasskey)).not.toContain('backup-user-handle');
  });

  it('云端 profile 更新在环境运行中保留实时状态与数据目录，新环境仍走标准路径', () => {
    const crypto = new EnvelopeCrypto(KEK);
    const profiles = new ProfileRepository(source);
    const running = makeProfile();
    profiles.save({ ...running, status: 'running' });
    const transfer = new ConfigurationTransfer({
      db: source, profileRepo: profiles, proxyRepo: new ProxyRepository(source, crypto),
      accountRepo: new AccountRepository(source, crypto), groupRepo: new GroupRepository(source),
      rpaRepo: new RpaRepository(source, crypto),
      profilesDir: join(dir, 'source-profiles'), localWorkspaceId: 'source-workspace',
    });

    const cloudUpdate: ConfigurationResourcePayload = {
      resourceType: 'profile', resourceId: running.id,
      value: { ...running, name: '云端新名称', status: 'idle', updatedAt: new Date().toISOString() },
    };
    transfer.apply([cloudUpdate], []);

    const updated = profiles.get(running.id);
    expect(updated?.name).toBe('云端新名称');
    expect(updated?.status).toBe('running');
    expect(updated?.storage).toEqual(running.storage);

    const freshId = 'sync-fresh-profile';
    transfer.apply([{
      resourceType: 'profile',
      resourceId: freshId,
      value: { ...running, id: freshId, name: '云端新环境', status: 'idle' },
    }], []);
    const fresh = profiles.get(freshId);
    expect(fresh?.status).toBe('idle');
    expect(fresh?.storage).toEqual({ userDataDir: join(dir, 'source-profiles', freshId) });
  });
});
