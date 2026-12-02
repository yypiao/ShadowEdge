import { ShadowEdgeError } from '@shadowedge/core';
import type {
  AccountCredential,
  PasskeyCredentialInfo,
  PasskeyCredentialMaterial,
  Uuid,
} from '@shadowedge/core';
import type { EnvelopeCrypto } from '@shadowedge/crypto';
import { allRows, getRow, localWorkspaceId, type ShadowEdgeDb } from './db.js';

interface PasskeyRow {
  id: string;
  account_id: string;
  profile_id: string;
  rp_id: string;
  credential_id: string;
  user_name: string | null;
  user_display_name: string | null;
  sign_count: number;
  secret_ciphertext: string;
  secret_wrapped_key: string;
  secret_iv: string;
  last_used_at: string | null;
  created_at: string;
}

function rowToInfo(row: PasskeyRow): PasskeyCredentialInfo {
  return {
    id: row.id,
    accountId: row.account_id,
    profileId: row.profile_id,
    rpId: row.rp_id,
    userName: row.user_name ?? undefined,
    userDisplayName: row.user_display_name ?? undefined,
    signCount: row.sign_count,
    lastUsedAt: row.last_used_at ?? undefined,
    createdAt: row.created_at,
  };
}

function optionalString(value: unknown, maxLength = 1024): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** 密文也可能来自损坏或旧版本数据库，恢复前必须重新验证完整结构。 */
export function parsePasskeyMaterial(value: unknown): PasskeyCredentialMaterial {
  if (typeof value !== 'object' || value === null) {
    throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', 'Passkey 密文格式无效');
  }
  const input = value as Record<string, unknown>;
  const credentialId = optionalString(input.credentialId, 4096);
  const rpId = optionalString(input.rpId, 253)?.toLowerCase();
  const privateKey = optionalString(input.privateKey, 8192);
  if (!credentialId || !rpId || !privateKey || input.isResidentCredential !== true ||
    typeof input.signCount !== 'number' || !Number.isSafeInteger(input.signCount) || input.signCount < 0) {
    throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', 'Passkey 密文缺少必要字段或不是常驻凭据');
  }
  return {
    credentialId,
    isResidentCredential: true,
    rpId,
    privateKey,
    userHandle: optionalString(input.userHandle, 4096),
    signCount: input.signCount,
    largeBlob: optionalString(input.largeBlob, 8192),
    backupEligibility: optionalBoolean(input.backupEligibility),
    backupState: optionalBoolean(input.backupState),
    userName: optionalString(input.userName, 512),
    userDisplayName: optionalString(input.userDisplayName, 512),
  };
}

export class PasskeyRepository {
  private readonly workspaceId: string;

  constructor(
    private readonly handle: ShadowEdgeDb,
    private readonly crypto: EnvelopeCrypto,
  ) {
    this.workspaceId = localWorkspaceId(handle);
  }

  list(accountId: Uuid): PasskeyCredentialInfo[] {
    return allRows<PasskeyRow>(
      this.handle.db,
      `SELECT p.* FROM passkey_credentials p
       JOIN account_credentials a ON a.id = p.account_id
       JOIN profiles owner ON owner.id = p.profile_id
       WHERE p.account_id = ? AND owner.workspace_id = ? AND a.deleted_at IS NULL ORDER BY p.created_at DESC`,
      accountId,
      this.workspaceId,
    ).map(rowToInfo);
  }

  get(id: Uuid): PasskeyCredentialInfo | undefined {
    const row = this.getRow(id);
    return row ? rowToInfo(row) : undefined;
  }

  reveal(id: Uuid): PasskeyCredentialMaterial {
    const row = this.getRow(id);
    if (!row) throw new ShadowEdgeError('E_PASSKEY_NOT_FOUND', 'Passkey 不存在或已删除');
    return this.revealRow(row);
  }

  create(account: AccountCredential, materialInput: PasskeyCredentialMaterial): PasskeyCredentialInfo {
    if (!getRow<{ id: string }>(
      this.handle.db,
      `SELECT a.id FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE a.id = ? AND a.profile_id = ? AND p.workspace_id = ? AND a.deleted_at IS NULL`,
      account.id,
      account.profileId,
      this.workspaceId,
    )) {
      throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在或不属于当前工作区');
    }
    const material = parsePasskeyMaterial(materialInput);
    const duplicate = getRow<PasskeyRow>(
      this.handle.db,
      `SELECT credential.* FROM passkey_credentials credential
       JOIN profiles p ON p.id = credential.profile_id
       WHERE credential.account_id = ? AND credential.credential_id = ? AND p.workspace_id = ?`,
      account.id,
      material.credentialId,
      this.workspaceId,
    );
    if (duplicate) {
      const existing = this.revealRow(duplicate);
      if (existing.rpId !== material.rpId || existing.privateKey !== material.privateKey) {
        throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', '网站返回了与已有凭据冲突的 Passkey');
      }
      return rowToInfo(duplicate);
    }
    const id = crypto.randomUUID();
    const sealed = this.crypto.sealContext(JSON.stringify(material), 'passkey-credential', id);
    this.handle.db.prepare(
      `INSERT INTO passkey_credentials (
        id, account_id, profile_id, rp_id, credential_id, user_name, user_display_name,
        sign_count, secret_ciphertext, secret_wrapped_key, secret_iv, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      account.id,
      account.profileId,
      material.rpId,
      material.credentialId,
      material.userName ?? null,
      material.userDisplayName ?? null,
      material.signCount,
      sealed.ciphertext,
      sealed.wrappedKey,
      sealed.iv,
      new Date().toISOString(),
    );
    return this.get(id)!;
  }

  restore(info: PasskeyCredentialInfo, materialInput: PasskeyCredentialMaterial): PasskeyCredentialInfo {
    if (!getRow<{ id: string }>(
      this.handle.db,
      `SELECT a.id FROM account_credentials a
       JOIN profiles p ON p.id = a.profile_id
       WHERE a.id = ? AND a.profile_id = ? AND p.workspace_id = ?`,
      info.accountId,
      info.profileId,
      this.workspaceId,
    )) {
      throw new ShadowEdgeError('E_ACCOUNT_NOT_FOUND', '账号凭据不存在或不属于当前工作区');
    }
    const material = parsePasskeyMaterial(materialInput);
    if (!info.id || !info.accountId || !info.profileId ||
      info.rpId !== material.rpId || info.signCount !== material.signCount) {
      throw new ShadowEdgeError('E_BACKUP_INVALID', 'Passkey 备份元数据与完整凭据不一致');
    }
    const sealed = this.crypto.sealContext(JSON.stringify(material), 'passkey-credential', info.id);
    this.handle.db.prepare(
      `INSERT INTO passkey_credentials (
        id, account_id, profile_id, rp_id, credential_id, user_name, user_display_name,
        sign_count, secret_ciphertext, secret_wrapped_key, secret_iv, last_used_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      info.id, info.accountId, info.profileId, material.rpId, material.credentialId,
      material.userName ?? null, material.userDisplayName ?? null, material.signCount,
      sealed.ciphertext, sealed.wrappedKey, sealed.iv, info.lastUsedAt ?? null, info.createdAt,
    );
    return this.get(info.id)!;
  }

  listMaterials(profileId: Uuid): Array<{ id: Uuid; material: PasskeyCredentialMaterial }> {
    return allRows<PasskeyRow>(
      this.handle.db,
      `SELECT p.* FROM passkey_credentials p
       JOIN account_credentials a ON a.id = p.account_id
       JOIN profiles owner ON owner.id = p.profile_id
       WHERE p.profile_id = ? AND owner.workspace_id = ? AND a.deleted_at IS NULL ORDER BY p.created_at`,
      profileId,
      this.workspaceId,
    ).map((row) => ({ id: row.id, material: this.revealRow(row) }));
  }

  hasCredentials(profileId: Uuid): boolean {
    return (getRow<{ count: number }>(
      this.handle.db,
      `SELECT COUNT(*) AS count FROM passkey_credentials p
       JOIN account_credentials a ON a.id = p.account_id
       JOIN profiles owner ON owner.id = p.profile_id
       WHERE p.profile_id = ? AND owner.workspace_id = ? AND a.deleted_at IS NULL`,
      profileId,
      this.workspaceId,
    )?.count ?? 0) > 0;
  }

  recordAssertion(profileId: Uuid, materialInput: PasskeyCredentialMaterial): PasskeyCredentialInfo | undefined {
    const material = parsePasskeyMaterial(materialInput);
    const row = getRow<PasskeyRow>(
      this.handle.db,
      `SELECT p.* FROM passkey_credentials p
       JOIN account_credentials a ON a.id = p.account_id
       JOIN profiles owner ON owner.id = p.profile_id
       WHERE p.profile_id = ? AND p.credential_id = ? AND p.rp_id = ?
         AND owner.workspace_id = ? AND a.deleted_at IS NULL`,
      profileId,
      material.credentialId,
      material.rpId,
      this.workspaceId,
    );
    if (!row) return undefined;
    const existing = this.revealRow(row);
    if (existing.rpId !== material.rpId || existing.privateKey !== material.privateKey) {
      throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', '签名事件与已保存的 Passkey 不匹配');
    }
    if (material.signCount < existing.signCount) {
      throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', 'Passkey 签名计数器发生回退，已拒绝保存');
    }
    const sealed = this.crypto.sealContext(JSON.stringify(material), 'passkey-credential', row.id);
    this.handle.db.prepare(
      `UPDATE passkey_credentials SET sign_count = ?, secret_ciphertext = ?,
       secret_wrapped_key = ?, secret_iv = ?, last_used_at = ? WHERE id = ?
         AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(
      material.signCount,
      sealed.ciphertext,
      sealed.wrappedKey,
      sealed.iv,
      new Date().toISOString(),
      row.id,
      this.workspaceId,
    );
    return this.get(row.id);
  }

  delete(id: Uuid): PasskeyCredentialInfo {
    const existing = this.get(id);
    if (!existing) throw new ShadowEdgeError('E_PASSKEY_NOT_FOUND', 'Passkey 不存在或已删除');
    this.handle.db.prepare(
      `DELETE FROM passkey_credentials WHERE id = ?
       AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = profile_id AND p.workspace_id = ?)`,
    ).run(id, this.workspaceId);
    return existing;
  }

  private revealRow(row: PasskeyRow): PasskeyCredentialMaterial {
    const value: unknown = JSON.parse(this.crypto.unsealContext(
      row.secret_ciphertext,
      row.secret_wrapped_key,
      row.secret_iv,
      'passkey-credential',
      row.id,
    ));
    return parsePasskeyMaterial(value);
  }

  private getRow(id: Uuid): PasskeyRow | undefined {
    return getRow<PasskeyRow>(
      this.handle.db,
      `SELECT credential.* FROM passkey_credentials credential
       JOIN profiles p ON p.id = credential.profile_id
       WHERE credential.id = ? AND p.workspace_id = ?`,
      id,
      this.workspaceId,
    );
  }
}
