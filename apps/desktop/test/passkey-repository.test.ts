import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ShadowEdgeError } from '@shadowedge/core';
import type { BrowserProfile, PasskeyCredentialMaterial } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';

const KEK = '72'.repeat(32);
const PRIVATE_KEY = 'passkey-private-key-must-stay-encrypted';

function material(patch: Partial<PasskeyCredentialMaterial> = {}): PasskeyCredentialMaterial {
  return {
    credentialId: 'credential-001',
    isResidentCredential: true,
    rpId: 'example.com',
    privateKey: PRIVATE_KEY,
    userHandle: 'user-handle-001',
    signCount: 1,
    userName: 'alice@example.com',
    userDisplayName: 'Alice',
    backupEligibility: false,
    backupState: false,
    ...patch,
  };
}

function makeProfile(): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id: 'passkey-profile',
    orgId: 'local',
    name: 'passkey-profile',
    tags: [],
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: 'passkey-profile' }),
    ownerId: 'local',
    sharedWith: [],
    storage: { userDataDir: 'profiles/passkey', remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

describe('Passkey 加密仓储', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let accounts: AccountRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-passkey-repo-'));
    handle = openDatabase(':memory:');
    new ProfileRepository(handle).save(makeProfile());
    accounts = new AccountRepository(handle, new EnvelopeCrypto(KEK));
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function createAccount() {
    return accounts.upsert({
      profileId: 'passkey-profile',
      label: 'Passkey shop',
      origin: 'https://login.example.com',
      username: 'alice@example.com',
      usernameSelector: '#email',
      passwordSelector: '#password',
      password: 'not-a-passkey-secret',
    });
  }

  it('完整凭据按资源 ID 信封加密，管理信息不包含私钥', () => {
    const account = createAccount();
    const saved = accounts.passkeys.create(account, material());
    const listed = accounts.passkeys.list(account.id);
    expect(listed).toEqual([saved]);
    expect(saved).toMatchObject({
      accountId: account.id,
      profileId: account.profileId,
      rpId: 'example.com',
      userName: 'alice@example.com',
      signCount: 1,
    });
    expect(JSON.stringify(saved)).not.toContain('privateKey');
    expect(JSON.stringify(saved)).not.toContain(PRIVATE_KEY);
    expect(JSON.stringify(saved)).not.toContain('user-handle-001');
    expect(accounts.passkeys.reveal(saved.id)).toEqual(material());
    expect(accounts.passkeys.listMaterials(account.profileId)).toEqual([{ id: saved.id, material: material() }]);
    expect(accounts.passkeys.hasCredentials(account.profileId)).toBe(true);

    const raw = handle.db.prepare('SELECT * FROM passkey_credentials WHERE id = ?').get(saved.id);
    expect(raw).toMatchObject({ secret_ciphertext: expect.any(String), sign_count: 1 });
    expect(JSON.stringify(raw)).not.toContain(PRIVATE_KEY);
    expect(JSON.stringify(raw)).not.toContain('user-handle-001');
  });

  it('数据库重开后可恢复，签名计数器和密文随真实断言更新', () => {
    const path = join(dir, 'passkeys.db');
    handle.close();
    handle = openDatabase(path);
    new ProfileRepository(handle).save(makeProfile());
    accounts = new AccountRepository(handle, new EnvelopeCrypto(KEK));
    const account = createAccount();
    const saved = accounts.passkeys.create(account, material());
    const original = handle.db.prepare('SELECT secret_ciphertext FROM passkey_credentials WHERE id = ?').get(saved.id);
    handle.close();
    expect(readFileSync(path, 'utf8')).not.toContain(PRIVATE_KEY);

    handle = openDatabase(path);
    accounts = new AccountRepository(handle, new EnvelopeCrypto(KEK));
    expect(accounts.passkeys.reveal(saved.id)).toEqual(material());
    const asserted = accounts.passkeys.recordAssertion(account.profileId, material({ signCount: 2 }));
    expect(asserted).toMatchObject({ id: saved.id, signCount: 2, lastUsedAt: expect.any(String) });
    expect(accounts.passkeys.reveal(saved.id).signCount).toBe(2);
    const updated = handle.db.prepare('SELECT secret_ciphertext FROM passkey_credentials WHERE id = ?').get(saved.id);
    expect(updated).not.toEqual(original);
    expect(accounts.passkeys.recordAssertion('another-profile', material({ signCount: 3 }))).toBeUndefined();
    expect(() => accounts.passkeys.recordAssertion(account.profileId, material({ signCount: 1 })))
      .toThrowError(expect.objectContaining<Partial<ShadowEdgeError>>({ code: 'E_PASSKEY_UNAVAILABLE' }));
  });

  it('账号回收站会停用 Passkey，恢复后还原，永久删除会级联清除', () => {
    const account = createAccount();
    const saved = accounts.passkeys.create(account, material());
    accounts.delete(account.id);
    expect(accounts.passkeys.list(account.id)).toEqual([]);
    expect(accounts.passkeys.listMaterials(account.profileId)).toEqual([]);
    expect(accounts.passkeys.hasCredentials(account.profileId)).toBe(false);
    expect(accounts.passkeys.recordAssertion(account.profileId, material({ signCount: 2 }))).toBeUndefined();

    accounts.restore(account.id);
    expect(accounts.passkeys.list(account.id)).toHaveLength(1);
    expect(accounts.passkeys.listMaterials(account.profileId)).toHaveLength(1);
    accounts.delete(account.id);
    accounts.deletePermanently(account.id);
    expect(handle.db.prepare('SELECT * FROM passkey_credentials WHERE id = ?').get(saved.id)).toBeUndefined();
  });

  it('拒绝非常驻凭据、缺私钥和非法计数器', () => {
    const account = createAccount();
    expect(() => accounts.passkeys.create(account, material({ isResidentCredential: false })))
      .toThrowError(expect.objectContaining<Partial<ShadowEdgeError>>({ code: 'E_PASSKEY_UNAVAILABLE' }));
    expect(() => accounts.passkeys.create(account, material({ privateKey: '' })))
      .toThrowError(expect.objectContaining<Partial<ShadowEdgeError>>({ code: 'E_PASSKEY_UNAVAILABLE' }));
    expect(() => accounts.passkeys.create(account, material({ signCount: -1 })))
      .toThrowError(expect.objectContaining<Partial<ShadowEdgeError>>({ code: 'E_PASSKEY_UNAVAILABLE' }));
  });
});
