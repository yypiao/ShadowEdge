import type {
  AuthSessionInfo,
  BrowserStorageState,
  ProfileStateSyncListResult,
  ProfileStateSyncObject,
  ProfileStateSyncPayload,
  ProfileStateSyncPutResult,
  ProfileStateSyncUploadResult,
  ProfileStateVersionReason,
  Uuid,
} from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { sealProfileStateSyncObject, unsealProfileStateSyncObject } from '@shadowedge/sync';
import { SYNC_REQUEST_RETRIES, type AuthClient } from './auth-client.js';
import { getRow, type ShadowEdgeDb } from './db.js';
import { isStorageState } from './profile-backup.js';
import type { StorageStateRepository } from './storage-state-repository.js';
import type { WorkspaceKeys } from './workspace-keys.js';

const PROFILE_STATE_PATH = '/v1/personal-sync/profile-states';
const OUTBOX_PREFIX = 'profile_state_sync_outbox:';
const GENERATION_PREFIX = 'profile_state_sync_generation:';

interface ProfileStateSyncDeps {
  auth: Pick<AuthClient, 'getSession' | 'authorized'>;
  keys: Pick<WorkspaceKeys, 'profileStateCrypto'>;
  states: Pick<StorageStateRepository, 'reveal'>;
  db: ShadowEdgeDb;
  now?: () => Date;
}

/** 主进程内的登录态传输服务；任何解密正文都不经由此服务返回渲染层。 */
export class ProfileStateSyncService {
  private operation: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ProfileStateSyncDeps) {}

  uploadCurrent(
    profileId: Uuid,
    reason: Extract<ProfileStateVersionReason, 'manual' | 'close'> = 'manual',
  ): Promise<ProfileStateSyncUploadResult> {
    return this.exclusive(() => this.uploadExclusive(profileId, reason));
  }

  list(profileId: Uuid): Promise<ProfileStateSyncObject[]> {
    return this.exclusive(() => {
      this.requireSession();
      return this.listExclusive(profileId);
    });
  }

  download(
    profileId: Uuid,
    deviceId: Uuid,
    stateGeneration: number,
  ): Promise<ProfileStateSyncPayload> {
    return this.exclusive(async () => {
      const session = this.requireSession();
      const selected = (await this.listExclusive(profileId)).find(
        (object) =>
          object.descriptor.deviceId === deviceId &&
          object.descriptor.stateGeneration === stateGeneration,
      );
      if (!selected)
        throw new ShadowEdgeError('E_SYNC_STATE_NOT_FOUND', '云端登录态版本不存在或已过期');
      const payload = unsealProfileStateSyncObject(
        this.deps.keys.profileStateCrypto(session.workspace.id),
        selected,
      );
      if (!isStorageState(payload.state)) throw invalidState('云端登录态正文结构无效');
      return payload;
    });
  }

  private async uploadExclusive(
    profileId: Uuid,
    reason: Extract<ProfileStateVersionReason, 'manual' | 'close'>,
  ): Promise<ProfileStateSyncUploadResult> {
    const session = this.requireSession();
    const outboxKey = this.outboxKey(session, profileId);
    let object = this.pendingObject(session, profileId);
    if (!object) {
      const state = this.deps.states.reveal(profileId);
      if (!state) {
        throw new ShadowEdgeError(
          'E_STORAGE_STATE_NOT_FOUND',
          '当前还没有可上传的登录态，请先启动环境并正常停止一次',
        );
      }
      object = await this.createObject(session, profileId, state, reason);
      // 先持久化密文再发起请求；响应丢失后可按原代际幂等重试。
      this.setMeta(outboxKey, JSON.stringify(object));
    }

    let result: ProfileStateSyncPutResult;
    try {
      result = await this.put(object);
    } catch (error) {
      if (!(error instanceof ShadowEdgeError) || error.code !== 'E_SYNC_STATE_CONFLICT')
        throw error;
      const pending = unsealProfileStateSyncObject(
        this.deps.keys.profileStateCrypto(session.workspace.id),
        object,
      );
      object = await this.createObject(session, profileId, pending.state, object.descriptor.reason);
      this.setMeta(outboxKey, JSON.stringify(object));
      result = await this.put(object);
    }
    this.deps.db.transaction(() => {
      this.setMeta(
        this.generationKey(session, profileId),
        String(object.descriptor.stateGeneration),
      );
      this.deps.db.db.prepare('DELETE FROM meta WHERE key=?').run(outboxKey);
    });
    return { created: result.created, descriptor: object.descriptor };
  }

  private async createObject(
    session: AuthSessionInfo,
    profileId: Uuid,
    state: BrowserStorageState,
    reason: ProfileStateVersionReason,
  ): Promise<ProfileStateSyncObject> {
    const remote = await this.listExclusive(profileId);
    const remoteGeneration = remote.reduce(
      (latest, object) => Math.max(latest, object.descriptor.stateGeneration),
      0,
    );
    const localGeneration = Number(this.meta(this.generationKey(session, profileId)) ?? 0);
    return sealProfileStateSyncObject(
      this.deps.keys.profileStateCrypto(session.workspace.id),
      {
        workspaceId: session.workspace.id,
        profileId,
        deviceId: session.deviceId,
        stateGeneration: Math.max(remoteGeneration, localGeneration) + 1,
        capturedAt: (this.deps.now?.() ?? new Date()).toISOString(),
        reason,
      },
      state,
    );
  }

  private async put(object: ProfileStateSyncObject): Promise<ProfileStateSyncPutResult> {
    const result = await this.deps.auth.authorized<ProfileStateSyncPutResult>(PROFILE_STATE_PATH, {
      method: 'PUT',
      body: object,
      retries: SYNC_REQUEST_RETRIES,
    });
    if (!result || typeof result.created !== 'boolean') throw invalidState('服务端上传响应无效');
    return result;
  }

  private async listExclusive(profileId: Uuid): Promise<ProfileStateSyncObject[]> {
    const session = this.requireSession();
    const objects: ProfileStateSyncObject[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.deps.auth.authorized<ProfileStateSyncListResult>(PROFILE_STATE_PATH, {
        query: { profileId, limit: '50', ...(cursor ? { cursor } : {}) },
        retries: SYNC_REQUEST_RETRIES,
      });
      if (
        !page ||
        !Array.isArray(page.objects) ||
        (page.nextCursor !== undefined && typeof page.nextCursor !== 'string')
      ) {
        throw invalidState('服务端登录态列表响应无效');
      }
      for (const object of page.objects) {
        const descriptor = object?.descriptor;
        if (
          !descriptor ||
          descriptor.workspaceId !== session.workspace.id ||
          descriptor.profileId !== profileId ||
          typeof descriptor.deviceId !== 'string' ||
          !Number.isSafeInteger(descriptor.stateGeneration) ||
          descriptor.stateGeneration <= 0
        ) {
          throw invalidState('服务端返回了其他工作区或环境的登录态');
        }
        objects.push(object);
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw invalidState('服务端登录态分页游标未前进');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return objects;
  }

  private pendingObject(
    session: AuthSessionInfo,
    profileId: Uuid,
  ): ProfileStateSyncObject | undefined {
    const raw = this.meta(this.outboxKey(session, profileId));
    if (!raw) return undefined;
    let object: ProfileStateSyncObject;
    try {
      object = JSON.parse(raw) as ProfileStateSyncObject;
      unsealProfileStateSyncObject(this.deps.keys.profileStateCrypto(session.workspace.id), object);
    } catch (error) {
      throw invalidState('本机待上传登录态已损坏，请检查本地数据后再重试', error);
    }
    const descriptor = object.descriptor;
    if (
      descriptor.workspaceId !== session.workspace.id ||
      descriptor.profileId !== profileId ||
      descriptor.deviceId !== session.deviceId
    ) {
      throw invalidState('本机待上传登录态与当前账号或设备不匹配');
    }
    return object;
  }

  private requireSession(): AuthSessionInfo {
    const session = this.deps.auth.getSession();
    if (!session) throw new ShadowEdgeError('E_AUTH_REQUIRED', '请先登录账号');
    return session;
  }

  private outboxKey(session: AuthSessionInfo, profileId: Uuid): string {
    return `${OUTBOX_PREFIX}${session.workspace.id}:${profileId}:${session.deviceId}`;
  }

  private generationKey(session: AuthSessionInfo, profileId: Uuid): string {
    return `${GENERATION_PREFIX}${session.workspace.id}:${profileId}:${session.deviceId}`;
  }

  private meta(key: string): string | undefined {
    return getRow<{ value: string }>(this.deps.db.db, 'SELECT value FROM meta WHERE key=?', key)
      ?.value;
  }

  private setMeta(key: string, value: string): void {
    this.deps.db.db
      .prepare(
        'INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, value);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation);
    this.operation = result.catch(() => undefined);
    return result;
  }
}

function invalidState(message: string, cause?: unknown): ShadowEdgeError {
  return new ShadowEdgeError('E_SYNC_STATE_INVALID', message, { cause });
}
