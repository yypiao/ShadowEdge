import { createHash } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ShadowEdgeError } from '@shadowedge/core';
import type {
  ConfigurationBinding, ConfigurationBindingCreateInput, ConfigurationResourceCounts,
  SyncCipherEnvelope, SyncDeviceState, SyncKeyMode, SyncObject, SyncObjectInput, SyncResourceType,
} from '@shadowedge/core';
import { randomUUID } from 'node:crypto';
import { generateWorkspaceKey, parseDevicePublicKey, wrapWorkspaceKeyForDevice } from '@shadowedge/crypto';
import { WorkspaceKeyVault } from './workspace-key-vault.js';

export interface AuthContext { userId: string; workspaceId: string; deviceId: string; sessionId: string }
interface BindingRow extends RowDataPacket {
  id: string; user_id: string; workspace_id: string; local_workspace_id: string; device_id: string;
  idempotency_key: string; config_schema_version: number; manifest_hash: string;
  resource_counts: ConfigurationResourceCounts | string; status: ConfigurationBinding['status'];
  created_at: Date; confirmed_at: Date | null; unbound_at: Date | null;
}
interface StateRow extends RowDataPacket {
  latest_change_seq: number; active_snapshot_id: string | null; recovery_wrapped_key: string | null;
  recovery_key_hint: string | null;
  key_mode?: SyncKeyMode; managed_workspace_key?: string | null;
}
interface SnapshotRow extends RowDataPacket {
  id: string; status: 'uploading' | 'ready' | 'committed' | 'aborted' | 'expired';
  expected_object_count: number; received_object_count: number; manifest_hash: string;
  expected_base_change_seq: number; expires_at: Date;
}
interface ObjectRow extends RowDataPacket {
  workspace_id: string; resource_type: SyncResourceType; resource_id: string; revision: number;
  change_seq: number | null; key_version: number; ciphertext: string; wrapped_key: string; iv: string;
  payload_hash: string; schema_version: number; deleted: boolean;
}

const iso = (value: Date): string => value.toISOString();
const counts = (value: ConfigurationResourceCounts | string): ConfigurationResourceCounts =>
  typeof value === 'string' ? JSON.parse(value) as ConfigurationResourceCounts : value;
const binding = (row: BindingRow): ConfigurationBinding => ({
  id: row.id, userId: row.user_id, workspaceId: row.workspace_id, localWorkspaceId: row.local_workspace_id,
  deviceId: row.device_id, idempotencyKey: row.idempotency_key, configSchemaVersion: row.config_schema_version,
  manifestHash: row.manifest_hash, resourceCounts: counts(row.resource_counts), status: row.status,
  createdAt: iso(row.created_at), confirmedAt: row.confirmed_at ? iso(row.confirmed_at) : undefined,
  unboundAt: row.unbound_at ? iso(row.unbound_at) : undefined,
});

async function transaction<T>(pool: Pool, operation: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const value = await operation(connection);
    await connection.commit();
    return value;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

function payloadHash(envelope: SyncCipherEnvelope): string {
  return createHash('sha256').update(JSON.stringify({
    ciphertext: envelope.ciphertext, wrappedKey: envelope.wrappedKey, iv: envelope.iv,
    keyVersion: envelope.keyVersion, schemaVersion: envelope.schemaVersion,
  })).digest('hex');
}
function manifestHash(objects: Array<Pick<SyncObject, 'resourceType' | 'resourceId' | 'revision'> & { envelope: SyncCipherEnvelope }>): string {
  const canonical = [...objects].sort((a, b) =>
    `${a.resourceType}:${a.resourceId}`.localeCompare(`${b.resourceType}:${b.resourceId}`),
  ).map((object) => `${object.resourceType}:${object.resourceId}:${object.revision}:${object.envelope.payloadHash}`);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
function validateEnvelope(envelope: SyncCipherEnvelope): void {
  if (envelope.payloadHash !== payloadHash(envelope)) {
    throw new ShadowEdgeError('E_INVALID_INPUT', '同步密文校验和不匹配');
  }
}
const toObject = (row: ObjectRow): SyncObject => ({
  workspaceId: row.workspace_id, resourceType: row.resource_type, resourceId: row.resource_id,
  revision: row.revision, changeSeq: row.change_seq ?? undefined, deleted: Boolean(row.deleted),
  envelope: {
    ciphertext: row.ciphertext, wrappedKey: row.wrapped_key, iv: row.iv, payloadHash: row.payload_hash,
    keyVersion: row.key_version, schemaVersion: row.schema_version,
  },
});

export class PersonalSyncService {
  constructor(private readonly pool: Pool, private readonly keyVault: WorkspaceKeyVault) {}

  async createBinding(auth: AuthContext, input: ConfigurationBindingCreateInput): Promise<ConfigurationBinding> {
    if (input.deviceId !== auth.deviceId) throw new ShadowEdgeError('E_PERMISSION_DENIED', '绑定设备与登录设备不一致');
    const [existingRows] = await this.pool.query<BindingRow[]>(
      'SELECT * FROM configuration_bindings WHERE user_id=? AND idempotency_key=? LIMIT 1', [auth.userId, input.idempotencyKey],
    );
    if (existingRows[0]) {
      if (existingRows[0].manifest_hash !== input.manifestHash || existingRows[0].local_workspace_id !== input.localWorkspaceId) {
        throw new ShadowEdgeError('E_CONFIGURATION_BIND_CONFLICT', '相同幂等键对应了不同的配置清单');
      }
      return binding(existingRows[0]);
    }
    const [owners] = await this.pool.query<BindingRow[]>(
      'SELECT * FROM configuration_bindings WHERE local_workspace_id=? AND unbound_at IS NULL LIMIT 1', [input.localWorkspaceId],
    );
    if (owners[0] && owners[0].user_id !== auth.userId) {
      throw new ShadowEdgeError('E_CONFIGURATION_BOUND_TO_OTHER_USER', '此本地工作区已绑定到其他账号');
    }
    const id = randomUUID();
    try {
      await this.pool.execute<ResultSetHeader>(
        `INSERT INTO configuration_bindings
         (id,user_id,workspace_id,local_workspace_id,device_id,idempotency_key,config_schema_version,manifest_hash,resource_counts,status,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,'pending',UTC_TIMESTAMP(3))`,
        [id, auth.userId, auth.workspaceId, input.localWorkspaceId, input.deviceId, input.idempotencyKey,
          input.configSchemaVersion, input.manifestHash, JSON.stringify(input.resourceCounts)],
      );
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        throw new ShadowEdgeError('E_CONFIGURATION_BIND_CONFLICT', '绑定请求已存在，请重试读取状态', { retryable: true });
      }
      throw error;
    }
    return this.getBinding(auth, id);
  }

  async confirmBinding(auth: AuthContext, bindingId: string, expectedManifest: string): Promise<ConfigurationBinding> {
    const current = await this.getBinding(auth, bindingId);
    if (current.manifestHash !== expectedManifest) {
      throw new ShadowEdgeError('E_CONFIGURATION_BIND_CONFLICT', '绑定期间配置清单已变化');
    }
    await this.pool.execute<ResultSetHeader>(
      `UPDATE configuration_bindings SET status='bound',confirmed_at=COALESCE(confirmed_at,UTC_TIMESTAMP(3))
       WHERE id=? AND user_id=? AND unbound_at IS NULL`, [bindingId, auth.userId],
    );
    return this.getBinding(auth, bindingId);
  }

  async getBinding(auth: AuthContext, bindingId: string): Promise<ConfigurationBinding> {
    const [rows] = await this.pool.query<BindingRow[]>(
      'SELECT * FROM configuration_bindings WHERE id=? AND user_id=? AND workspace_id=? LIMIT 1',
      [bindingId, auth.userId, auth.workspaceId],
    );
    if (!rows[0]) throw new ShadowEdgeError('E_CONFIGURATION_BIND_NOT_FOUND', '配置绑定不存在');
    return binding(rows[0]);
  }

  async unbind(auth: AuthContext, bindingId: string): Promise<void> {
    await this.getBinding(auth, bindingId);
    await this.pool.execute<ResultSetHeader>(
      'UPDATE configuration_bindings SET unbound_at=UTC_TIMESTAMP(3) WHERE id=? AND unbound_at IS NULL', [bindingId],
    );
  }

  async deviceState(auth: AuthContext): Promise<SyncDeviceState> {
    const [states] = await this.pool.query<StateRow[]>(
      'SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint,key_mode,managed_workspace_key FROM sync_workspace_state WHERE workspace_id=? LIMIT 1',
      [auth.workspaceId],
    );
    const state = states[0];
    if (!state) throw new ShadowEdgeError('E_SYNC_NOT_FOUND', '个人同步工作区不存在');
    const [devices] = await this.pool.query<RowDataPacket[]>(
      'SELECT wrapped_workspace_key FROM sync_devices WHERE workspace_id=? AND device_id=? LIMIT 1', [auth.workspaceId, auth.deviceId],
    );
    const wrapped = (devices[0] as { wrapped_workspace_key?: string | null } | undefined)?.wrapped_workspace_key;
    const keyMode = state.key_mode ?? 'account';
    return {
      keyStatus: wrapped ? 'ready' : keyMode === 'account' ? 'not-initialized' : state.recovery_wrapped_key ? 'recovery-required' : 'not-initialized',
      keyMode,
      latestChangeSeq: Number(state.latest_change_seq),
      wrappedWorkspaceKey: wrapped ?? undefined,
      recoveryWrappedKey: state.recovery_wrapped_key ?? undefined,
      recoveryKeyHint: state.recovery_key_hint ?? undefined,
    };
  }

  async registerDevice(auth: AuthContext, input: {
    publicKey: string; wrappedWorkspaceKey?: string; recoveryWrappedKey?: string; recoveryKeyHint?: string;
  }): Promise<SyncDeviceState> {
    await this.pool.execute<ResultSetHeader>('UPDATE devices SET public_key=?,last_seen_at=UTC_TIMESTAMP(3) WHERE id=? AND user_id=?', [input.publicKey, auth.deviceId, auth.userId]);
    await transaction(this.pool, async (connection) => {
      const [states] = await connection.query<StateRow[]>(
        'SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint,key_mode,managed_workspace_key FROM sync_workspace_state WHERE workspace_id=? FOR UPDATE', [auth.workspaceId],
      );
      const state = states[0];
      if (!state) throw new ShadowEdgeError('E_SYNC_NOT_FOUND', '个人同步工作区不存在');
      if ((state.key_mode ?? 'account') === 'account') {
        // 老客户端首次同步会提交恢复密钥材料；空工作区可继续沿用旧模式，避免生成服务端无法解开的对象。
        if (input.wrappedWorkspaceKey && input.recoveryWrappedKey) {
          if (state.managed_workspace_key || Number(state.latest_change_seq) > 0) {
            throw new ShadowEdgeError('E_SYNC_UNAVAILABLE', '请升级桌面客户端后再同步此账号工作区');
          }
          await connection.execute<ResultSetHeader>(
            `UPDATE sync_workspace_state SET key_mode='recovery',recovery_wrapped_key=?,recovery_key_hint=?,updated_at=UTC_TIMESTAMP(3)
             WHERE workspace_id=?`,
            [input.recoveryWrappedKey, input.recoveryKeyHint ?? null, auth.workspaceId],
          );
          await connection.execute<ResultSetHeader>(
            `INSERT INTO sync_devices (workspace_id,device_id,wrapped_workspace_key,key_version,authorized_at,updated_at)
             VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
             ON DUPLICATE KEY UPDATE wrapped_workspace_key=VALUES(wrapped_workspace_key),authorized_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3)`,
            [auth.workspaceId, auth.deviceId, input.wrappedWorkspaceKey],
          );
          return;
        }
        const workspaceKey = state.managed_workspace_key
          ? this.keyVault.open(state.managed_workspace_key)
          : generateWorkspaceKey();
        if (!state.managed_workspace_key) {
          await connection.execute<ResultSetHeader>(
            'UPDATE sync_workspace_state SET managed_workspace_key=?,updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=?',
            [this.keyVault.seal(workspaceKey), auth.workspaceId],
          );
        }
        const wrappedWorkspaceKey = wrapWorkspaceKeyForDevice(workspaceKey, parseDevicePublicKey(input.publicKey));
        await connection.execute<ResultSetHeader>(
          `INSERT INTO sync_devices (workspace_id,device_id,wrapped_workspace_key,key_version,authorized_at,updated_at)
           VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
           ON DUPLICATE KEY UPDATE wrapped_workspace_key=VALUES(wrapped_workspace_key),authorized_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3)`,
          [auth.workspaceId, auth.deviceId, wrappedWorkspaceKey],
        );
        return;
      }
      if (!state.recovery_wrapped_key) {
        if (!input.wrappedWorkspaceKey || !input.recoveryWrappedKey) {
          throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '首次同步必须初始化工作区密钥和恢复密钥');
        }
        await connection.execute<ResultSetHeader>(
          'UPDATE sync_workspace_state SET recovery_wrapped_key=?,recovery_key_hint=?,updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=?',
          [input.recoveryWrappedKey, input.recoveryKeyHint ?? null, auth.workspaceId],
        );
      }
      if (input.wrappedWorkspaceKey) {
        await connection.execute<ResultSetHeader>(
          `INSERT INTO sync_devices (workspace_id,device_id,wrapped_workspace_key,key_version,authorized_at,updated_at)
           VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
           ON DUPLICATE KEY UPDATE wrapped_workspace_key=VALUES(wrapped_workspace_key),authorized_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3)`,
          [auth.workspaceId, auth.deviceId, input.wrappedWorkspaceKey],
        );
      }
    });
    return this.deviceState(auth);
  }

  async createSnapshot(auth: AuthContext, input: {
    idempotencyKey: string; expectedBaseChangeSeq: number; manifestHash: string; objects: SyncObject[];
  }): Promise<{ snapshotId: string; status: string }> {
    await this.requireDevice(auth);
    if (input.manifestHash !== manifestHash(input.objects)) throw new ShadowEdgeError('E_INVALID_INPUT', '快照清单校验失败');
    for (const object of input.objects) {
      if (object.workspaceId !== auth.workspaceId || object.revision !== 1) throw new ShadowEdgeError('E_INVALID_INPUT', '初始快照资源版本无效');
      validateEnvelope(object.envelope);
    }
    const [existing] = await this.pool.query<SnapshotRow[]>(
      'SELECT id,status,expected_object_count,received_object_count,manifest_hash,expected_base_change_seq,expires_at FROM sync_snapshots WHERE workspace_id=? AND idempotency_key=? LIMIT 1',
      [auth.workspaceId, input.idempotencyKey],
    );
    if (existing[0]) {
      if (existing[0].manifest_hash !== input.manifestHash) throw new ShadowEdgeError('E_SYNC_CONFLICT', '相同快照幂等键对应了不同清单');
      return { snapshotId: existing[0].id, status: existing[0].status };
    }
    const snapshotId = randomUUID();
    try {
      await transaction(this.pool, async (connection) => {
        const [states] = await connection.query<StateRow[]>(
          'SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint FROM sync_workspace_state WHERE workspace_id=? FOR UPDATE', [auth.workspaceId],
        );
        if (Number(states[0]?.latest_change_seq) !== input.expectedBaseChangeSeq) {
          throw new ShadowEdgeError('E_SYNC_CONFLICT', '云端配置已变化，请先拉取后再上传');
        }
        await connection.execute<ResultSetHeader>(
          `INSERT INTO sync_snapshots (id,workspace_id,idempotency_key,status,expected_object_count,received_object_count,manifest_hash,created_at,expires_at,expected_base_change_seq)
           VALUES (?,?,?,'uploading',?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 HOUR),?)`,
          [snapshotId, auth.workspaceId, input.idempotencyKey, input.objects.length, input.objects.length, input.manifestHash, input.expectedBaseChangeSeq],
        );
        for (const object of input.objects) await this.insertObject(connection, auth.workspaceId, object, null, snapshotId);
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        const [rows] = await this.pool.query<SnapshotRow[]>(
          'SELECT id,status,expected_object_count,received_object_count,manifest_hash,expected_base_change_seq,expires_at FROM sync_snapshots WHERE workspace_id=? AND idempotency_key=? LIMIT 1',
          [auth.workspaceId, input.idempotencyKey],
        );
        if (rows[0]?.manifest_hash === input.manifestHash) return { snapshotId: rows[0].id, status: rows[0].status };
      }
      throw error;
    }
    return { snapshotId, status: 'uploading' };
  }

  async commitSnapshot(auth: AuthContext, snapshotId: string, expectedManifest: string): Promise<{ latestChangeSeq: number }> {
    await this.requireDevice(auth);
    return transaction(this.pool, async (connection) => {
      const [snapshots] = await connection.query<SnapshotRow[]>(
        'SELECT id,status,expected_object_count,received_object_count,manifest_hash,expected_base_change_seq,expires_at FROM sync_snapshots WHERE id=? AND workspace_id=? FOR UPDATE',
        [snapshotId, auth.workspaceId],
      );
      const snapshot = snapshots[0];
      if (!snapshot) throw new ShadowEdgeError('E_SYNC_NOT_FOUND', '同步快照不存在');
      if (snapshot.status === 'committed') {
        const [committedStates] = await connection.query<StateRow[]>(
          'SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint FROM sync_workspace_state WHERE workspace_id=?', [auth.workspaceId],
        );
        return { latestChangeSeq: Number(committedStates[0]?.latest_change_seq ?? 0) };
      }
      if (snapshot.status !== 'uploading' || snapshot.manifest_hash !== expectedManifest || snapshot.expires_at.getTime() <= Date.now()) {
        throw new ShadowEdgeError('E_SYNC_CONFLICT', '同步快照状态或清单无效');
      }
      const [states] = await connection.query<StateRow[]>(
        'SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint FROM sync_workspace_state WHERE workspace_id=? FOR UPDATE', [auth.workspaceId],
      );
      let sequence = Number(states[0]?.latest_change_seq ?? 0);
      if (sequence !== snapshot.expected_base_change_seq) throw new ShadowEdgeError('E_SYNC_CONFLICT', '云端配置已变化，请重新同步');
      const [objects] = await connection.query<ObjectRow[]>(
        'SELECT * FROM sync_objects WHERE staging_snapshot_id=? ORDER BY resource_type,resource_id FOR UPDATE', [snapshotId],
      );
      if (objects.length !== snapshot.expected_object_count || objects.length !== snapshot.received_object_count) {
        throw new ShadowEdgeError('E_SYNC_CONFLICT', '同步快照对象数量不完整');
      }
      for (const object of objects) {
        sequence += 1;
        await connection.execute<ResultSetHeader>(
          'UPDATE sync_objects SET change_seq=?,staging_snapshot_id=NULL,updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=? AND resource_type=? AND resource_id=? AND revision=?',
          [sequence, auth.workspaceId, object.resource_type, object.resource_id, object.revision],
        );
      }
      await connection.execute<ResultSetHeader>(
        'UPDATE sync_snapshots SET status=\'committed\',committed_at=UTC_TIMESTAMP(3) WHERE id=?', [snapshotId],
      );
      await connection.execute<ResultSetHeader>(
        `UPDATE sync_workspace_state SET latest_change_seq=?,active_snapshot_id=?,sync_enabled_at=COALESCE(sync_enabled_at,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3)
         WHERE workspace_id=?`, [sequence, snapshotId, auth.workspaceId],
      );
      return { latestChangeSeq: sequence };
    });
  }

  async push(auth: AuthContext, input: { baseChangeSeq: number; objects: SyncObjectInput[] }): Promise<{ latestChangeSeq: number }> {
    await this.requireDevice(auth);
    return transaction(this.pool, async (connection) => {
      const [states] = await connection.query<StateRow[]>(
        'SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint FROM sync_workspace_state WHERE workspace_id=? FOR UPDATE', [auth.workspaceId],
      );
      let sequence = Number(states[0]?.latest_change_seq ?? 0);
      if (sequence !== input.baseChangeSeq) throw new ShadowEdgeError('E_SYNC_CONFLICT', '本地同步基线已过期，请先拉取云端变更');
      const seen = new Set<string>();
      for (const object of input.objects) {
        const key = `${object.resourceType}:${object.resourceId}`;
        if (seen.has(key)) throw new ShadowEdgeError('E_INVALID_INPUT', '同一资源不能在一个批次中重复提交');
        seen.add(key);
        if (object.workspaceId !== auth.workspaceId || object.baseChangeSeq !== input.baseChangeSeq) throw new ShadowEdgeError('E_INVALID_INPUT', '同步资源归属或基线无效');
        validateEnvelope(object.envelope);
        const [current] = await connection.query<Array<RowDataPacket & { revision: number }>>(
          `SELECT revision FROM sync_objects WHERE workspace_id=? AND resource_type=? AND resource_id=? AND change_seq IS NOT NULL
           ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [auth.workspaceId, object.resourceType, object.resourceId],
        );
        const expected = Number(current[0]?.revision ?? 0) + 1;
        if (object.revision !== expected) throw new ShadowEdgeError('E_SYNC_CONFLICT', `资源 ${key} 版本冲突`);
        sequence += 1;
        await this.insertObject(connection, auth.workspaceId, object, sequence, null);
      }
      await connection.execute<ResultSetHeader>(
        'UPDATE sync_workspace_state SET latest_change_seq=?,updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=?', [sequence, auth.workspaceId],
      );
      return { latestChangeSeq: sequence };
    });
  }

  async pull(auth: AuthContext, after: number, limit: number): Promise<{ objects: SyncObject[]; nextChangeSeq: number; hasMore: boolean }> {
    await this.requireDevice(auth);
    const [rows] = await this.pool.query<ObjectRow[]>(
      `SELECT * FROM sync_objects WHERE workspace_id=? AND change_seq IS NOT NULL AND change_seq>?
       ORDER BY change_seq ASC LIMIT ?`, [auth.workspaceId, after, limit + 1],
    );
    const hasMore = rows.length > limit;
    const selected = hasMore ? rows.slice(0, limit) : rows;
    return {
      objects: selected.map(toObject),
      nextChangeSeq: Number(selected.at(-1)?.change_seq ?? after), hasMore,
    };
  }

  private async requireDevice(auth: AuthContext): Promise<void> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT wrapped_workspace_key FROM sync_devices WHERE workspace_id=? AND device_id=? AND wrapped_workspace_key IS NOT NULL LIMIT 1',
      [auth.workspaceId, auth.deviceId],
    );
    if (!rows[0]) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '当前设备尚未获得工作区密钥');
  }

  private async insertObject(
    connection: PoolConnection, workspaceId: string, object: SyncObject, changeSeq: number | null, stagingSnapshotId: string | null,
  ): Promise<void> {
    await connection.execute<ResultSetHeader>(
      `INSERT INTO sync_objects
       (workspace_id,resource_type,resource_id,revision,change_seq,key_version,ciphertext,wrapped_key,iv,payload_hash,schema_version,deleted,staging_snapshot_id,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [workspaceId, object.resourceType, object.resourceId, object.revision, changeSeq, object.envelope.keyVersion,
        object.envelope.ciphertext, object.envelope.wrappedKey, object.envelope.iv, object.envelope.payloadHash,
        object.envelope.schemaVersion, object.deleted, stagingSnapshotId],
    );
  }
}
