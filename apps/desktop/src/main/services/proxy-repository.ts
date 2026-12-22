import type { ProxyCredential, Uuid } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import type { EnvelopeCrypto } from '@shadowedge/crypto';
import { allRows, getRow, localWorkspaceId, type ShadowEdgeDb } from './db.js';

interface ProxyRow {
  id: string;
  workspace_id: string | null;
  org_id: string;
  label: string;
  protocol: string;
  host: string;
  port: number;
  username: string | null;
  secret_ciphertext: string | null;
  secret_wrapped_key: string | null;
  secret_iv: string | null;
  sticky_session: string | null;
  upstream_id: string | null;
  provider: string | null;
  external_ref: string | null;
  tags: string;
}

/** secretRef 指向本地加密保险箱的标记，真实密文在三列信封字段里。 */
export const VAULT_SECRET_REF = 'vault:proxy-secret';

function rowToCredential(row: ProxyRow): ProxyCredential {
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? undefined,
    orgId: row.org_id,
    label: row.label,
    protocol: row.protocol as ProxyCredential['protocol'],
    host: row.host,
    port: row.port,
    username: row.username ?? undefined,
    secretRef: row.secret_ciphertext ? VAULT_SECRET_REF : undefined,
    stickySession: row.sticky_session ? (JSON.parse(row.sticky_session) as ProxyCredential['stickySession']) : undefined,
    upstreamId: row.upstream_id ?? undefined,
    provider: row.provider === 'clash-verge' || row.provider === 'manual' ? row.provider : undefined,
    externalRef: row.external_ref ?? undefined,
    tags: JSON.parse(row.tags) as string[],
  };
}

/**
 * 代理凭据仓储。密码一律经 EnvelopeCrypto（purpose=proxy-secret）加密落库，
 * 明文只存在于调用方内存中；reveal() 供内核链路与用户主动打开的单条编辑页使用。
 */
export class ProxyRepository {
  private readonly workspaceId: string;

  constructor(
    private readonly handle: ShadowEdgeDb,
    private readonly crypto: EnvelopeCrypto,
  ) {
    this.workspaceId = localWorkspaceId(handle);
  }

  list(): ProxyCredential[] {
    const rows = allRows<ProxyRow>(
      this.handle.db,
      'SELECT * FROM proxies WHERE workspace_id = ? ORDER BY label',
      this.workspaceId,
    );
    return rows.map(rowToCredential);
  }

  get(id: Uuid): ProxyCredential | undefined {
    const row = getRow<ProxyRow>(
      this.handle.db,
      'SELECT * FROM proxies WHERE id = ? AND workspace_id = ?',
      id,
      this.workspaceId,
    );
    return row ? rowToCredential(row) : undefined;
  }

  upsert(credential: ProxyCredential & { password?: string }): ProxyCredential {
    const raw = getRow<Pick<ProxyRow, 'workspace_id'>>(
      this.handle.db,
      'SELECT workspace_id FROM proxies WHERE id = ?',
      credential.id,
    );
    if (raw && raw.workspace_id !== this.workspaceId) {
      throw new ShadowEdgeError('E_PROXY_NOT_FOUND', '代理不存在或不属于当前工作区');
    }
    const existingCredential = raw ? this.get(credential.id) : undefined;
    credential = {
      ...credential,
      workspaceId: this.workspaceId,
      orgId: existingCredential?.orgId ?? credential.orgId,
    };
    let sealed: { ciphertext: string; wrappedKey: string; iv: string } | null = null;
    if (credential.password !== undefined) {
      // 编辑器会显式回显密码；此时空字符串代表用户主动清除，而不是“未提供”。
      if (credential.password !== '') sealed = this.crypto.seal(credential.password, 'proxy-secret');
    } else if (credential.secretRef?.startsWith('enc:')) {
      // 兼容旧的 base64 假加密输入：还原明文后立即用真信封加密重存。
      const plaintext = Buffer.from(credential.secretRef.slice(4), 'base64').toString('utf-8');
      sealed = this.crypto.seal(plaintext, 'proxy-secret');
    } else if (credential.secretRef === VAULT_SECRET_REF) {
      // 已存量的密文保持不变（仅更新其他字段）。
      const existing = getRow<Pick<ProxyRow, 'secret_ciphertext' | 'secret_wrapped_key' | 'secret_iv'>>(
        this.handle.db,
        'SELECT secret_ciphertext, secret_wrapped_key, secret_iv FROM proxies WHERE id = ? AND workspace_id = ?',
        credential.id,
        this.workspaceId,
      );
      if (existing?.secret_ciphertext && existing.secret_wrapped_key && existing.secret_iv) {
        sealed = {
          ciphertext: existing.secret_ciphertext,
          wrappedKey: existing.secret_wrapped_key,
          iv: existing.secret_iv,
        };
      }
    }

    this.handle.db
      .prepare(
        `INSERT INTO proxies (id, workspace_id, org_id, label, protocol, host, port, username,
           secret_ciphertext, secret_wrapped_key, secret_iv, sticky_session, upstream_id, provider, external_ref, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workspace_id=excluded.workspace_id, org_id=excluded.org_id, label=excluded.label, protocol=excluded.protocol, host=excluded.host,
           port=excluded.port, username=excluded.username,
           secret_ciphertext=excluded.secret_ciphertext, secret_wrapped_key=excluded.secret_wrapped_key,
           secret_iv=excluded.secret_iv, sticky_session=excluded.sticky_session,
           upstream_id=excluded.upstream_id, provider=excluded.provider, external_ref=excluded.external_ref,
           tags=excluded.tags`,
      )
      .run(
        credential.id,
        this.workspaceId,
        credential.orgId,
        credential.label,
        credential.protocol,
        credential.host,
        credential.port,
        credential.username ?? null,
        sealed?.ciphertext ?? null,
        sealed?.wrappedKey ?? null,
        sealed?.iv ?? null,
        credential.stickySession ? JSON.stringify(credential.stickySession) : null,
        credential.upstreamId ?? null,
        credential.provider ?? null,
        credential.externalRef ?? null,
        JSON.stringify(credential.tags),
      );

    const { password: _omitted, ...rest } = credential;
    return { ...rest, workspaceId: this.workspaceId, secretRef: sealed ? VAULT_SECRET_REF : undefined };
  }

  /** 解封代理密码；不得进入列表、日志或事件，单条编辑 IPC 可按需读取。 */
  reveal(id: Uuid): string | undefined {
    const row = getRow<Pick<ProxyRow, 'secret_ciphertext' | 'secret_wrapped_key' | 'secret_iv'>>(
      this.handle.db,
      'SELECT secret_ciphertext, secret_wrapped_key, secret_iv FROM proxies WHERE id = ? AND workspace_id = ?',
      id,
      this.workspaceId,
    );
    if (!row?.secret_ciphertext || !row.secret_wrapped_key || !row.secret_iv) return undefined;
    return this.crypto.unseal(row.secret_ciphertext, row.secret_wrapped_key, row.secret_iv, 'proxy-secret');
  }

  delete(id: Uuid): void {
    this.handle.db.prepare('DELETE FROM proxies WHERE id = ? AND workspace_id = ?').run(id, this.workspaceId);
  }

  clearUpstreamReferences(id: Uuid): void {
    this.handle.db.prepare(
      'UPDATE proxies SET upstream_id = NULL WHERE upstream_id = ? AND workspace_id = ?',
    ).run(id, this.workspaceId);
  }
}
