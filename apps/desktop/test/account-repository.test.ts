import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { generateFingerprint } from '@shadowedge/fingerprint';
import {
  AccountRepository,
  normalizeAccountOrigin,
} from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';

const KEK = '11'.repeat(32);
const PASSWORD = 'account-secret-must-not-leak';

function makeProfile(): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id: 'account-profile',
    orgId: 'local',
    name: 'account-profile',
    tags: [],
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: 'account-profile' }),
    ownerId: 'local',
    sharedWith: [],
    storage: { userDataDir: 'profiles/account', remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

describe('账号凭据加密仓储', () => {
  let dir: string;
  let handle: ShadowEdgeDb | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-account-repo-'));
    handle = openDatabase(':memory:');
    new ProfileRepository(handle).save(makeProfile());
  });

  afterEach(() => {
    handle?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('密码以信封密文落库，列表与返回值不包含 password', () => {
    const accounts = new AccountRepository(handle!, new EnvelopeCrypto(KEK));
    const saved = accounts.upsert({
      profileId: 'account-profile',
      label: 'Shop',
      origin: 'https://example.com',
      username: 'alice',
      usernameSelector: '#email',
      passwordSelector: '#password',
      submitSelector: '#submit',
      password: PASSWORD,
    });
    expect(saved.id).toBeTruthy();
    expect(saved).not.toHaveProperty('password');
    expect(saved).toMatchObject({ kind: 'custom', tags: [] });
    expect(accounts.list('account-profile')).toEqual([saved]);
    expect(accounts.reveal(saved.id)).toEqual({ credential: saved, password: PASSWORD });

    const raw = handle!.db.prepare('SELECT * FROM account_credentials WHERE id = ?').get(saved.id);
    expect(JSON.stringify(raw)).not.toContain(PASSWORD);
    expect(raw).toMatchObject({ secret_ciphertext: expect.any(String) });
  });

  it('更新时省略密码会保留原密文，删除环境会级联删除凭据', () => {
    const accounts = new AccountRepository(handle!, new EnvelopeCrypto(KEK));
    const saved = accounts.upsert({
      profileId: 'account-profile',
      label: 'Old',
      origin: 'https://example.com',
      username: 'alice',
      usernameSelector: '#email',
      passwordSelector: '#password',
      password: PASSWORD,
    });
    const updated = accounts.upsert({
      id: saved.id,
      profileId: 'account-profile',
      label: 'New',
      origin: 'https://example.com',
      username: 'alice',
      usernameSelector: '#email',
      passwordSelector: '#password',
    });
    expect(updated.label).toBe('New');
    expect(updated.createdAt).toBe(saved.createdAt);
    expect(accounts.reveal(saved.id).password).toBe(PASSWORD);

    new ProfileRepository(handle!).delete('account-profile');
    expect(accounts.list('account-profile')).toEqual([]);
  });

  it('使用相同 KEK 重启数据库后仍可解密', () => {
    const path = join(dir, 'accounts.db');
    handle!.close();
    handle = openDatabase(path);
    new ProfileRepository(handle).save(makeProfile());
    const saved = new AccountRepository(handle, new EnvelopeCrypto(KEK)).upsert({
      profileId: 'account-profile',
      label: 'Persistent',
      origin: 'https://example.com',
      username: 'alice',
      usernameSelector: '#email',
      passwordSelector: '#password',
      password: PASSWORD,
    });
    handle.close();
    expect(readFileSync(path, 'utf8')).not.toContain(PASSWORD);

    handle = openDatabase(path);
    expect(new AccountRepository(handle, new EnvelopeCrypto(KEK)).reveal(saved.id).password).toBe(
      PASSWORD,
    );
  });

  it('新建必须提供密码，origin 只允许 HTTPS 或本机 HTTP', () => {
    const accounts = new AccountRepository(handle!, new EnvelopeCrypto(KEK));
    const base = {
      profileId: 'account-profile',
      label: 'Shop',
      username: 'alice',
      usernameSelector: '#email',
      passwordSelector: '#password',
    };
    expect(() => accounts.upsert({ ...base, origin: 'https://example.com' })).toThrowError(
      expect.objectContaining({ code: 'E_ACCOUNT_PASSWORD_REQUIRED' }),
    );
    for (const origin of [
      'http://example.com',
      'https://example.com/login',
      'https://user@example.com',
      'https://example.com/?next=1',
    ]) {
      expect(() => normalizeAccountOrigin(origin)).toThrowError(
        expect.objectContaining({ code: 'E_ACCOUNT_ORIGIN_MISMATCH' }),
      );
    }
    try {
      normalizeAccountOrigin(`https://alice:${PASSWORD}@example.com`);
      expect.unreachable('带用户信息的 origin 必须被拒绝');
    } catch (error) {
      expect(error).toMatchObject({ code: 'E_ACCOUNT_ORIGIN_MISMATCH' });
      expect(String(error)).not.toContain('alice');
      expect(String(error)).not.toContain(PASSWORD);
    }
    expect(normalizeAccountOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeAccountOrigin('https://example.com/')).toBe('https://example.com');
  });

  it('TOTP 密钥独立加密，更新保留密钥且仅显式禁用才清除', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const accounts = new AccountRepository(handle!, new EnvelopeCrypto(KEK));
    const saved = accounts.upsert({
      profileId: 'account-profile', label: 'Shop TOTP', origin: 'https://example.com', username: 'alice',
      usernameSelector: '#email', passwordSelector: '#password', password: PASSWORD,
      totp: { selector: '#otp', digits: 6, period: 30 },
      totpSecret: `otpauth://totp/Shop:alice?secret=${secret.toLowerCase()}`,
    });
    expect(saved.totp).toEqual({ selector: '#otp', digits: 6, period: 30 });
    expect(saved).not.toHaveProperty('totpSecret');
    expect(accounts.reveal(saved.id).totpSecret).toBe(secret);
    expect(JSON.stringify(handle!.db.prepare('SELECT * FROM account_credentials WHERE id = ?').get(saved.id)))
      .not.toContain(secret);

    const updated = accounts.upsert({
      ...saved, label: 'Shop TOTP updated', totp: { selector: '#code', digits: 8, period: 30 },
    });
    expect(updated.totp).toEqual({ selector: '#code', digits: 8, period: 30 });
    expect(accounts.reveal(saved.id).totpSecret).toBe(secret);
    const replacement = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const replaced = accounts.upsert({ ...updated, totpSecret: replacement });
    expect(accounts.reveal(saved.id).totpSecret).toBe(replacement);
    const disabled = accounts.upsert({ ...replaced, disableTotp: true });
    expect(disabled.totp).toBeUndefined();
    expect(accounts.reveal(saved.id).totpSecret).toBeUndefined();
    expect(() => accounts.upsert({
      profileId: 'account-profile', label: 'Missing secret', origin: 'https://example.com', username: 'alice',
      usernameSelector: '#email', passwordSelector: '#password', password: PASSWORD,
      totp: { selector: '#otp', digits: 6, period: 30 },
    })).toThrowError(expect.objectContaining({ code: 'E_ACCOUNT_TOTP_SECRET_REQUIRED' }));
  });

  it('删除先进入回收站，恢复保留秘密且仅回收站条目可永久删除', () => {
    const accounts = new AccountRepository(handle!, new EnvelopeCrypto(KEK));
    const saved = accounts.upsert({
      profileId: 'account-profile', label: 'Recycle', origin: 'https://example.com', username: 'alice',
      usernameSelector: '#email', passwordSelector: '#password', password: PASSWORD,
      totp: { selector: '#otp', digits: 6, period: 30 },
      totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    });
    expect(() => accounts.deletePermanently(saved.id)).toThrowError(expect.objectContaining({
      code: 'E_ACCOUNT_NOT_DELETED',
    }));

    accounts.delete(saved.id);
    expect(accounts.list('account-profile')).toEqual([]);
    expect(accounts.listDeleted('account-profile')).toHaveLength(1);
    expect(accounts.listDeleted('account-profile')[0]!.deletedAt).toEqual(expect.any(String));
    expect(() => accounts.reveal(saved.id)).toThrowError(expect.objectContaining({ code: 'E_ACCOUNT_NOT_FOUND' }));
    expect(() => accounts.upsert({ ...saved, label: 'Must restore first' })).toThrowError(expect.objectContaining({
      code: 'E_ACCOUNT_NOT_FOUND',
    }));
    expect(JSON.stringify(handle!.db.prepare('SELECT * FROM account_credentials WHERE id = ?').get(saved.id)))
      .not.toContain(PASSWORD);

    const restored = accounts.restore(saved.id);
    expect(restored.deletedAt).toBeUndefined();
    expect(accounts.reveal(saved.id)).toMatchObject({
      password: PASSWORD, totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    });
    accounts.delete(saved.id);
    accounts.deletePermanently(saved.id);
    expect(accounts.listDeleted('account-profile')).toEqual([]);
    expect(handle!.db.prepare('SELECT * FROM account_credentials WHERE id = ?').get(saved.id)).toBeUndefined();
  });

  it('跨环境汇总账号类型、标签和最近填充时间，秘密仍不进入列表', () => {
    const profiles = new ProfileRepository(handle!);
    profiles.save({
      ...makeProfile(),
      id: 'account-profile-2',
      name: 'account-profile-2',
      storage: { userDataDir: 'profiles/account-2', remoteRevision: 0, syncMode: 'local-only' },
    });
    const accounts = new AccountRepository(handle!, new EnvelopeCrypto(KEK));
    const shop = accounts.upsert({
      profileId: 'account-profile',
      kind: 'ecommerce',
      tags: [' 主账号 ', '美区', '主账号'],
      label: 'Shop',
      origin: 'https://example.com',
      username: 'alice',
      usernameSelector: '#email',
      passwordSelector: '#password',
      password: PASSWORD,
    });
    const mail = accounts.upsert({
      profileId: 'account-profile-2',
      kind: 'email',
      label: 'Mail',
      origin: 'https://mail.example.com',
      username: 'bob',
      usernameSelector: '#email',
      passwordSelector: '#password',
      password: 'mail-secret-must-not-leak',
    });
    expect(shop).toMatchObject({ kind: 'ecommerce', tags: ['主账号', '美区'] });
    expect(accounts.listWorkspace().accounts.map((account) => account.id)).toEqual([mail.id, shop.id]);

    const filled = accounts.markAutofilled(shop.id);
    expect(filled.lastAutofillAt).toEqual(expect.any(String));
    const updated = accounts.upsert({
      id: shop.id,
      profileId: shop.profileId,
      kind: shop.kind,
      tags: shop.tags,
      label: 'Shop renamed',
      origin: shop.origin,
      username: shop.username,
      usernameSelector: shop.usernameSelector,
      passwordSelector: shop.passwordSelector,
    });
    expect(updated.lastAutofillAt).toBe(filled.lastAutofillAt);
    expect(accounts.reveal(shop.id).password).toBe(PASSWORD);

    accounts.delete(mail.id);
    const workspace = accounts.listWorkspace();
    expect(workspace.accounts.map((account) => account.id)).toEqual([shop.id]);
    expect(workspace.deleted.map((account) => account.id)).toEqual([mail.id]);
    expect(JSON.stringify(workspace)).not.toContain(PASSWORD);
    expect(JSON.stringify(workspace)).not.toContain('mail-secret-must-not-leak');
    expect(() => accounts.upsert({
      ...updated,
      tags: Array.from({ length: 9 }, (_, index) => `tag-${index}`),
    })).toThrowError(expect.objectContaining({ code: 'E_INVALID_INPUT' }));
  });
});
