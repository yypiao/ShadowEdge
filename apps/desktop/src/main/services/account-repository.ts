import { ShadowEdgeError } from '@shadowedge/core';
import type { AccountCredential, AccountCredentialInput, AccountKind, AccountWorkspaceList, Uuid } from '@shadowedge/core';
import type { EnvelopeCrypto } from '@shadowedge/crypto';
import { allRows, getRow, localWorkspaceId, type ShadowEdgeDb } from './db.js';
import { normalizeTotpSecret } from './totp.js';
import { PasskeyRepository } from './passkey-repository.js';

interface AccountRow {
  id: string;
  profile_id: string;
  label: string;
  kind: string;
  tags_json: string;
  last_autofill_at: string | null;
  origin: string;
  username: string;
  username_selector: string;
  password_selector: string;
  submit_selector: string | null;
  secret_ciphertext: string;
  secret_wrapped_key: string;
  secret_iv: string;
  totp_selector: string | null;
  totp_digits: number | null;
  totp_period: number | null;
  totp_ciphertext: string | null;
  totp_wrapped_key: string | null;
  totp_iv: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

function rowToAccount(row: AccountRow): AccountCredential {
  return {
    id: row.id,
    profileId: row.profile_id,
    label: row.label,
    kind: existingAccountKind(row.kind),
    tags: parseAccountTags(row.tags_json),
    lastAutofillAt: row.last_autofill_at ?? undefined,
    origin: row.origin,
    username: row.username,
    usernameSelector: row.username_selector,
    passwordSelector: row.password_selector,
    submitSelector: row.submit_selector ?? undefined,
    totp: row.totp_selector && row.totp_ciphertext ? {
      selector: row.totp_selector,
      digits: row.totp_digits === 8 ? 8 : 6,
      period: 30,
    } : undefined,
    deletedAt: row.deleted_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 只允许精确 origin；HTTP 仅用于本机开发/测试，业务站点必须 HTTPS。 */
export function normalizeAccountOrigin(value: string): string {
  try {
    const url = new URL(value);
    const loopback =
      url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      throw new Error('业务站点必须使用 HTTPS');
    }
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      throw new Error('origin 不能包含路径、query、hash 或用户信息');
    }
    return url.origin;
  } catch (error) {
    throw new ShadowEdgeError(
      'E_ACCOUNT_ORIGIN_MISMATCH',
      '无效的账号 origin：仅允许不含路径、查询参数、片段和用户信息的 HTTPS 地址（本机可使用 HTTP）',
      { cause: error },
    );
  }
}

function existingAccountKind(value: string): AccountKind {
  switch (value) {
    case 'ecommerce':
    case 'payment':
    case 'email':
    case 'extension':
      return value;
    default:
      return 'custom';
  }
}

function normalizeAccountKind(value: string): AccountKind {
  const kind = existingAccountKind(value);
  if (kind === 'custom' && value !== 'custom') {
    throw new ShadowEdgeError('E_INVALID_INPUT', '未知的平台账号类型');
  }
  return kind;
}

function parseAccountTags(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
      : [];
  } catch {
    return [];
  }
}

function normalizeAccountTags(tags: string[]): string[] {
  const normalized = [...new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
  if (normalized.length > 8 || normalized.some((tag) => tag.length > 24)) {
    throw new ShadowEdgeError('E_INVALID_INPUT', '每个账号最多 8 个标签，且单个标签不能超过 24 个字符');
  }
  return normalized;
}

/** 密码只在 reveal 中短暂返回给主进程自动填充服务，不得经 IPC 暴露。 */
export class AccountRepository {
  readonly passkeys: PasskeyRepository;
  private readonly workspaceId: string;

  constructor(
    private readonly handle: ShadowEdgeDb,
    private readonly crypto: EnvelopeCrypto,
  ) {
    this.workspaceId = localWorkspaceId(handle);
    this.passkeys = new PasskeyRepository(handle, crypto);
  }

  list(profileId: Uuid): AccountCredential[] {
    return allRows<AccountRow>(
      this.handle.db,
      `SELECT a.* FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE a.profile_id = ? AND p.workspace_id = ? AND a.deleted_at IS NULL ORDER BY a.label`,
      profileId,
      this.workspaceId,
    ).map(rowToAccount);
  }

  listWorkspace(): AccountWorkspaceList {
    return { accounts: this.listAll(), deleted: this.listAllDeleted() };
  }

  listAll(): AccountCredential[] {
    return allRows<AccountRow>(
      this.handle.db,
      `SELECT a.* FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE p.workspace_id = ? AND a.deleted_at IS NULL ORDER BY a.label, a.created_at`,
      this.workspaceId,
    ).map(rowToAccount);
  }

  listAllDeleted(): AccountCredential[] {
    return allRows<AccountRow>(
      this.handle.db,
      `SELECT a.* FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE p.workspace_id = ? AND a.deleted_at IS NOT NULL ORDER BY a.deleted_at DESC`,
      this.workspaceId,
    ).map(rowToAccount);
  }

  listDeleted(profileId: Uuid): AccountCredential[] {
    return allRows<AccountRow>(
      this.handle.db,
      `SELECT a.* FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE a.profile_id = ? AND p.workspace_id = ? AND a.deleted_at IS NOT NULL ORDER BY a.deleted_at DESC`,
      profileId,
      this.workspaceId,
    ).map(rowToAccount);
  }

  get(id: Uuid): AccountCredential | undefined {
    const row = getRow<AccountRow>(
      this.handle.db,
      `SELECT a.* FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE a.id = ? AND p.workspace_id = ? AND a.deleted_at IS NULL`,
      id,
      this.workspaceId,
    );
    return row ? rowToAccount(row) : undefined;
  }

  upsert(input: AccountCredentialInput): AccountCredential {
    if (!getRow<{ id: string }>(
      this.handle.db,
      'SELECT id FROM profiles WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
      input.profileId,
      this.workspaceId,
    )) {
      throw new ShadowEdgeError('E_PROFILE_NOT_FOUND', '环境不存在或不属于当前工作区');
    }
    const existing = input.id ? this.getSecretRow(input.id) : undefined;
    if (input.id && !existing && getRow<{ id: string }>(
      this.handle.db,
      'SELECT id FROM account_credentials WHERE id = ?',
      input.id,
    )) {
      throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在或不属于当前工作区');
    }
    if (existing?.deleted_at) {
      throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '回收站中的凭据需要先恢复再编辑');
    }
    if (!existing && !input.password) {
      throw new ShadowEdgeError('E_ACCOUNT_PASSWORD_REQUIRED', '新建账号凭据必须提供密码');
    }
    if (!input.usernameSelector || !input.passwordSelector) {
      throw new ShadowEdgeError('E_ACCOUNT_SELECTOR_UNSAFE', '用户名和密码选择器不能为空');
    }
    if (input.disableTotp && input.totpSecret) {
      throw new ShadowEdgeError('E_ACCOUNT_TOTP_INVALID', '禁用二步验证时不能同时提供新密钥');
    }
    const totpEnabled = !input.disableTotp && (input.totp !== undefined || Boolean(existing?.totp_ciphertext));
    const totpSettings = input.totp ?? (existing?.totp_selector ? {
      selector: existing.totp_selector,
      digits: existing.totp_digits === 8 ? 8 as const : 6 as const,
      period: 30 as const,
    } : undefined);
    if (totpEnabled && (!totpSettings || !totpSettings.selector.trim() || totpSettings.selector.length > 512 ||
      ![6, 8].includes(totpSettings.digits) || totpSettings.period !== 30)) {
      throw new ShadowEdgeError('E_ACCOUNT_SELECTOR_UNSAFE', '二步验证码选择器无效，或验证码位数/周期不受支持');
    }
    const now = new Date().toISOString();
    const id = input.id ?? crypto.randomUUID();
    const kind = normalizeAccountKind(input.kind ?? (existing ? existingAccountKind(existing.kind) : 'custom'));
    const tags = normalizeAccountTags(input.tags ?? (existing ? parseAccountTags(existing.tags_json) : []));
    const sealed = input.password
      ? this.crypto.seal(input.password, 'account-secret')
      : {
          ciphertext: existing!.secret_ciphertext,
          wrappedKey: existing!.secret_wrapped_key,
          iv: existing!.secret_iv,
        };
    const totpSealed = !totpEnabled ? null : input.totpSecret
      ? this.crypto.seal(normalizeTotpSecret(input.totpSecret), 'account-totp-secret')
      : existing?.totp_ciphertext ? {
          ciphertext: existing.totp_ciphertext,
          wrappedKey: existing.totp_wrapped_key!,
          iv: existing.totp_iv!,
        }
      : (() => {
          throw new ShadowEdgeError('E_ACCOUNT_TOTP_SECRET_REQUIRED', '配置二步验证必须提供密钥');
        })();
    this.handle.db
      .prepare(
        `INSERT INTO account_credentials (
        id, profile_id, label, origin, username, username_selector, password_selector,
        submit_selector, secret_ciphertext, secret_wrapped_key, secret_iv,
        totp_selector, totp_digits, totp_period, totp_ciphertext, totp_wrapped_key, totp_iv,
        created_at, updated_at, kind, tags_json, last_autofill_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        profile_id=excluded.profile_id, label=excluded.label, origin=excluded.origin,
        username=excluded.username, username_selector=excluded.username_selector,
        password_selector=excluded.password_selector, submit_selector=excluded.submit_selector,
        secret_ciphertext=excluded.secret_ciphertext, secret_wrapped_key=excluded.secret_wrapped_key,
        secret_iv=excluded.secret_iv, totp_selector=excluded.totp_selector,
        totp_digits=excluded.totp_digits, totp_period=excluded.totp_period,
        totp_ciphertext=excluded.totp_ciphertext, totp_wrapped_key=excluded.totp_wrapped_key,
        totp_iv=excluded.totp_iv, updated_at=excluded.updated_at,
        kind=excluded.kind, tags_json=excluded.tags_json,
        last_autofill_at=excluded.last_autofill_at`,
      )
      .run(
        id,
        input.profileId,
        input.label,
        normalizeAccountOrigin(input.origin),
        input.username,
        input.usernameSelector,
        input.passwordSelector,
        input.submitSelector ?? null,
        sealed.ciphertext,
        sealed.wrappedKey,
        sealed.iv,
        totpEnabled ? totpSettings!.selector.trim() : null,
        totpEnabled ? totpSettings!.digits : null,
        totpEnabled ? 30 : null,
        totpSealed?.ciphertext ?? null,
        totpSealed?.wrappedKey ?? null,
        totpSealed?.iv ?? null,
        existing?.created_at ?? now,
        now,
        kind,
        JSON.stringify(tags),
        existing?.last_autofill_at ?? input.lastAutofillAt ?? null,
      );
    return this.get(id)!;
  }

  reveal(id: Uuid): { credential: AccountCredential; password: string; totpSecret?: string } {
    const row = this.getSecretRow(id);
    if (!row || row.deleted_at) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', `账号凭据 ${id} 不存在或已移入回收站`);
    const credential = rowToAccount(row);
    return {
      credential,
      password: this.crypto.unseal(
        row.secret_ciphertext,
        row.secret_wrapped_key,
        row.secret_iv,
        'account-secret',
      ),
      totpSecret: credential.totp && row.totp_ciphertext ? this.crypto.unseal(
        row.totp_ciphertext,
        row.totp_wrapped_key!,
        row.totp_iv!,
        'account-totp-secret',
      ) : undefined,
    };
  }

  markAutofilled(id: Uuid): AccountCredential {
    const result = this.handle.db.prepare(
      `UPDATE account_credentials SET last_autofill_at = ?
       WHERE id = ? AND deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(new Date().toISOString(), id, this.workspaceId);
    if (result.changes === 0) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在或已移入回收站');
    return this.get(id)!;
  }

  delete(id: Uuid): void {
    const result = this.handle.db.prepare(
      `UPDATE account_credentials SET deleted_at = ?
       WHERE id = ? AND deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(new Date().toISOString(), id, this.workspaceId);
    if (result.changes === 0) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在或已在回收站');
  }

  restore(id: Uuid): AccountCredential {
    const existing = this.getSecretRow(id);
    if (!existing?.deleted_at) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '回收站中不存在该账号凭据');
    this.handle.db.prepare(
      `UPDATE account_credentials SET deleted_at = NULL WHERE id = ?
       AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(id, this.workspaceId);
    return this.get(id)!;
  }

  deletePermanently(id: Uuid): void {
    const existing = this.getSecretRow(id);
    if (!existing) throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在');
    if (!existing.deleted_at) {
      throw new ShadowEdgeError('E_ACCOUNT_NOT_DELETED', '只有回收站中的账号凭据才能永久删除');
    }
    this.handle.db.prepare(
      `DELETE FROM account_credentials WHERE id = ?
       AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(id, this.workspaceId);
  }

  private getSecretRow(id: Uuid): AccountRow | undefined {
    return getRow<AccountRow>(
      this.handle.db,
      `SELECT a.* FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE a.id = ? AND p.workspace_id = ?`,
      id,
      this.workspaceId,
    );
  }
}
