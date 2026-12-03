import { randomUUID } from 'node:crypto';
import type {
  BrowserStorageState,
  ProfileStateRestoreResult,
  ProfileStateSummary,
  ProfileStateVersion,
  ProfileStateVersionList,
  ProfileStateVersionReason,
  Uuid,
} from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import type { EnvelopeCrypto } from '@shadowedge/crypto';
import { allRows, getRow, type ShadowEdgeDb } from './db.js';
import { countIndexedDatabases, countOpfsFiles } from './profile-state.js';

const MAX_VERSIONS_PER_PROFILE = 8;
const MAX_VERSION_STORAGE_BYTES = 384 * 1024 * 1024;

interface StateRow {
  state_ciphertext: string;
  state_wrapped_key: string;
  state_iv: string;
  created_at: string;
  updated_at: string | null;
}

interface StateVersionRow {
  id: string;
  profile_id: string;
  reason: ProfileStateVersionReason;
  cookie_count: number;
  origin_count: number;
  indexed_db_count: number;
  opfs_file_count: number;
  open_tab_count: number;
  storage_bytes: number;
  state_ciphertext: string;
  state_wrapped_key: string;
  state_iv: string;
  created_at: string;
}

/** 当前快照与历史版本分别加密；渲染层只能读取数量和时间，不能读取浏览器正文。 */
export class StorageStateRepository {
  constructor(
    private readonly handle: ShadowEdgeDb,
    private readonly crypto: EnvelopeCrypto,
  ) {}

  save(profileId: Uuid, state: BrowserStorageState): void {
    const sealed = this.crypto.seal(JSON.stringify(state), 'profile-cookie');
    const now = new Date().toISOString();
    this.handle.db.prepare(
      `INSERT INTO profile_storage_states
        (profile_id, state_ciphertext, state_wrapped_key, state_iv, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id) DO UPDATE SET
        state_ciphertext=excluded.state_ciphertext,
        state_wrapped_key=excluded.state_wrapped_key, state_iv=excluded.state_iv,
        updated_at=excluded.updated_at`,
    ).run(profileId, sealed.ciphertext, sealed.wrappedKey, sealed.iv, now, now);
  }

  reveal(profileId: Uuid): BrowserStorageState | undefined {
    const row = getRow<StateRow>(
      this.handle.db,
      'SELECT * FROM profile_storage_states WHERE profile_id = ?',
      profileId,
    );
    if (!row) return undefined;
    try {
      return JSON.parse(this.crypto.unseal(
        row.state_ciphertext,
        row.state_wrapped_key,
        row.state_iv,
        'profile-cookie',
      )) as BrowserStorageState;
    } catch (error) {
      throw new ShadowEdgeError('E_CRYPTO_UNSEAL_FAILED', '待恢复浏览器状态无法解封', {
        cause: error,
      });
    }
  }

  checkpoint(profileId: Uuid, state: BrowserStorageState, reason: 'manual' | 'close'): ProfileStateVersion {
    return this.handle.transaction(() => {
      this.save(profileId, state);
      return this.saveVersion(profileId, state, reason);
    });
  }

  listVersions(profileId: Uuid): ProfileStateVersionList {
    const currentRow = getRow<StateRow>(
      this.handle.db,
      'SELECT * FROM profile_storage_states WHERE profile_id = ?',
      profileId,
    );
    const currentState = this.reveal(profileId);
    const current = currentRow && currentState ? {
      updatedAt: currentRow.updated_at ?? currentRow.created_at,
      ...stateSummary(currentState),
    } : undefined;
    const versions = allRows<StateVersionRow>(
      this.handle.db,
      `SELECT * FROM profile_storage_state_versions
       WHERE profile_id = ? ORDER BY created_at DESC, rowid DESC`,
      profileId,
    ).map(toVersion);
    return { current, versions };
  }

  restore(profileId: Uuid, versionId: Uuid): ProfileStateRestoreResult {
    const selected = this.revealVersion(profileId, versionId);
    const { safetyVersion } = this.restoreState(profileId, selected.state);
    return { restored: true, version: selected.version, safetyVersion };
  }

  restoreState(profileId: Uuid, state: BrowserStorageState): { safetyVersion?: ProfileStateVersion } {
    const current = this.reveal(profileId);
    return this.handle.transaction(() => {
      // 先保存当前状态，再覆盖当前快照；任一步失败都不会丢失可追回版本。
      const safetyVersion = current
        ? this.saveVersion(profileId, current, 'before-restore')
        : undefined;
      this.save(profileId, state);
      return { safetyVersion };
    });
  }

  delete(profileId: Uuid): void {
    this.handle.transaction(() => {
      this.handle.db.prepare('DELETE FROM profile_storage_state_versions WHERE profile_id = ?').run(profileId);
      this.handle.db.prepare('DELETE FROM profile_storage_states WHERE profile_id = ?').run(profileId);
    });
  }

  saveVersion(
    profileId: Uuid,
    state: BrowserStorageState,
    reason: ProfileStateVersionReason,
  ): ProfileStateVersion {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    // AAD 绑定环境和版本，密文不能在环境之间调换后伪装成有效快照。
    const sealed = this.crypto.sealContext(JSON.stringify(state), 'profile-state-version', `${profileId}:${id}`);
    const summary = stateSummary(state);
    const storageBytes = Buffer.byteLength(sealed.ciphertext, 'utf8') +
      Buffer.byteLength(sealed.wrappedKey, 'utf8') + Buffer.byteLength(sealed.iv, 'utf8');
    this.handle.db.prepare(
      `INSERT INTO profile_storage_state_versions (
        id, profile_id, reason, cookie_count, origin_count, indexed_db_count,
        opfs_file_count, open_tab_count, storage_bytes,
        state_ciphertext, state_wrapped_key, state_iv, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, profileId, reason, summary.cookieCount, summary.originCount, summary.indexedDbCount,
      summary.opfsFileCount, summary.openTabCount, storageBytes,
      sealed.ciphertext, sealed.wrappedKey, sealed.iv, createdAt,
    );
    this.prune(profileId);
    return { id, profileId, createdAt, reason, storageBytes, ...summary };
  }

  private revealVersion(profileId: Uuid, versionId: Uuid): { version: ProfileStateVersion; state: BrowserStorageState } {
    const row = getRow<StateVersionRow>(
      this.handle.db,
      'SELECT * FROM profile_storage_state_versions WHERE id = ? AND profile_id = ?',
      versionId,
      profileId,
    );
    if (!row) throw new ShadowEdgeError('E_STORAGE_STATE_NOT_FOUND', '登录态版本不存在或已超过保留期');
    try {
      const state = JSON.parse(this.crypto.unsealContext(
        row.state_ciphertext,
        row.state_wrapped_key,
        row.state_iv,
        'profile-state-version',
        `${profileId}:${versionId}`,
      )) as BrowserStorageState;
      return { version: toVersion(row), state };
    } catch (error) {
      throw new ShadowEdgeError('E_CRYPTO_UNSEAL_FAILED', '登录态历史版本无法解封', { cause: error });
    }
  }

  private prune(profileId: Uuid): void {
    const rows = allRows<Pick<StateVersionRow, 'id' | 'storage_bytes'>>(
      this.handle.db,
      `SELECT id,storage_bytes FROM profile_storage_state_versions
       WHERE profile_id = ? ORDER BY created_at DESC, rowid DESC`,
      profileId,
    );
    let bytes = 0;
    let overflow = false;
    for (const [index, row] of rows.entries()) {
      overflow ||= index >= MAX_VERSIONS_PER_PROFILE ||
        (index > 0 && bytes + row.storage_bytes > MAX_VERSION_STORAGE_BYTES);
      if (overflow) {
        this.handle.db.prepare('DELETE FROM profile_storage_state_versions WHERE id = ?').run(row.id);
      } else {
        bytes += row.storage_bytes;
      }
    }
  }
}

function stateSummary(state: BrowserStorageState): ProfileStateSummary {
  return {
    cookieCount: state.cookies.length,
    originCount: state.origins.length,
    indexedDbCount: countIndexedDatabases(state),
    opfsFileCount: countOpfsFiles(state),
    openTabCount: state.openTabs?.length ?? 0,
  };
}

function toVersion(row: StateVersionRow): ProfileStateVersion {
  return {
    id: row.id,
    profileId: row.profile_id,
    createdAt: row.created_at,
    reason: row.reason,
    cookieCount: row.cookie_count,
    originCount: row.origin_count,
    indexedDbCount: row.indexed_db_count,
    opfsFileCount: row.opfs_file_count,
    openTabCount: row.open_tab_count,
    storageBytes: row.storage_bytes,
  };
}
