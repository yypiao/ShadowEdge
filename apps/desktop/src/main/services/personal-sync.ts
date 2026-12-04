import { randomUUID } from 'node:crypto';
import { ShadowEdgeError } from '@shadowedge/core';
import type {
  ConfigurationBinding, ConfigurationResourcePayload, LocalConfigurationBindingView,
  PersonalSyncStatus, SyncConflictItem, SyncNowResult, SyncObject, SyncObjectInput,
  SyncDeviceState, SyncRecoveryKeyResult, SyncResolveConflictInput, SyncResolveConflictResult,
  SyncRestoreInput, SyncRestoreResult, SyncResourceType, Uuid,
} from '@shadowedge/core';
import { hashSyncManifest, sealSyncObject, unsealSyncObject } from '@shadowedge/sync';
import type { AuthClient } from './auth-client.js';
import type { ConfigurationTransfer } from './configuration-transfer.js';
import { configurationContentHash } from './configuration-transfer.js';
import type { WorkspaceKeys } from './workspace-keys.js';
import { allRows, getRow, type ShadowEdgeDb } from './db.js';
import { localConflictVersion, parseConflictObject, remoteConflictVersion } from './sync-conflicts.js';

interface ResourceState {
  resource_type: SyncResourceType; resource_id: string; revision: number; content_hash: string;
  locator: string | null; deleted: number; updated_at: string;
}
interface StagedSnapshot { manifestHash: string; objects: SyncObject[]; contentHashes: Record<string, string> }
interface PullResponse { objects: SyncObject[]; nextChangeSeq: number; hasMore: boolean }
interface ConflictRow { resource_type: SyncResourceType; resource_id: string; remote_object: string; detected_at: string }
interface PersonalSyncDeps {
  auth: AuthClient; keys: WorkspaceKeys; transfer: ConfigurationTransfer; db: ShadowEdgeDb;
  localWorkspaceId: Uuid; activeProfileIds: () => Promise<Uuid[]>;
  onChanged?: () => void;
}

const META_BINDING = 'personal_sync_binding';
const META_IDEMPOTENCY = 'personal_sync_idempotency';
const META_STAGING = 'personal_sync_staging';
const META_CHANGE_SEQ = 'personal_sync_change_seq';
const META_LAST_SYNC = 'personal_sync_last_sync';
const META_LAST_ERROR = 'personal_sync_last_error';
const META_KEY_MODE = 'personal_sync_key_mode';
const META_KEY_STATUS = 'personal_sync_key_status';
const resourceKey = (type: SyncResourceType, id: string): string => `${type}:${id}`;

export class PersonalSyncService {
  private operation: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: PersonalSyncDeps) {}

  getBindingView(): LocalConfigurationBindingView {
    const binding = this.binding();
    return {
      localWorkspaceId: this.deps.localWorkspaceId,
      status: binding?.unboundAt ? 'unbound' : binding?.status ?? 'unbound',
      resourceCounts: this.deps.transfer.counts(),
      binding,
      blockers: binding && this.deps.auth.getSession()?.workspace.id !== binding.workspaceId ? ['bound-to-other-user'] : [],
    };
  }

  async getStatus(): Promise<PersonalSyncStatus> {
    const binding = this.binding();
    const workspaceId = this.deps.auth.getSession()?.workspace.id;
    return {
      localWorkspaceId: this.deps.localWorkspaceId,
      connection: this.conflictKeys().size > 0 ? 'conflict' : this.meta(META_LAST_ERROR) ? 'offline' : binding && workspaceId ? 'ready' : 'local-only',
      binding, bindingView: this.getBindingView(),
      keyStatus: workspaceId && this.deps.keys.hasWorkspaceKey(workspaceId) ? 'ready' : this.cachedKeyStatus() ?? (!binding ? 'not-initialized' : 'recovery-required'),
      keyMode: this.cachedKeyMode(),
      latestChangeSeq: this.changeSeq(), pendingResources: this.pendingResources().length,
      conflictCount: this.conflictKeys().size,
      recoveryKeyAvailable: workspaceId ? this.hasRecoveryKey(workspaceId) : false,
      lastSyncedAt: this.meta(META_LAST_SYNC), lastError: this.meta(META_LAST_ERROR),
    };
  }

  async listConflicts(): Promise<SyncConflictItem[]> {
    this.requireSession();
    const current = new Map(this.deps.transfer.list().map((resource) => [
      resourceKey(resource.resourceType, resource.resourceId), resource,
    ]));
    return allRows<ConflictRow>(this.deps.db.db,
      'SELECT resource_type,resource_id,remote_object,detected_at FROM sync_conflicts ORDER BY detected_at DESC')
      .map((row) => {
        const object = this.conflictObject(row);
        const key = resourceKey(row.resource_type, row.resource_id);
        return {
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          detectedAt: row.detected_at,
          local: localConflictVersion(current.get(key)),
          remote: remoteConflictVersion(object, () => this.decrypt(object)),
        };
      });
  }

  async resolveConflict(input: SyncResolveConflictInput): Promise<SyncResolveConflictResult> {
    return this.exclusive(async () => {
      this.requireSession();
      if (input.choice !== 'local' && input.choice !== 'remote') {
        throw new ShadowEdgeError('E_INVALID_INPUT', '未知的冲突处理方式');
      }
      const row = getRow<ConflictRow>(this.deps.db.db,
        'SELECT resource_type,resource_id,remote_object,detected_at FROM sync_conflicts WHERE resource_type=? AND resource_id=?',
        input.resourceType, input.resourceId);
      if (!row) throw new ShadowEdgeError('E_SYNC_CONFLICT', '这项冲突已经处理，请刷新冲突列表');
      const object = this.conflictObject(row);
      const key = resourceKey(row.resource_type, row.resource_id);
      const state = this.resourceStates().get(key) ?? emptyState({ resourceType: row.resource_type, resourceId: row.resource_id });
      const local = this.deps.transfer.list().find((resource) => resourceKey(resource.resourceType, resource.resourceId) === key);

      if (input.choice === 'local') {
        // 保留旧内容哈希，使该项继续进入待上传队列；基线提升到远端版本之后，下次同步才能顺序提交。
        this.saveResourceState(row.resource_type, row.resource_id, Math.max(state.revision, object.revision),
          state.content_hash, local ? this.locator(local) : state.locator ?? undefined, Boolean(state.deleted));
      } else {
        if ((await this.deps.activeProfileIds()).length > 0) {
          throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境，再使用云端版本覆盖本地配置');
        }
        const remoteResource = object.deleted ? undefined : this.decrypt(object);
        const deletionLocator = state.locator ?? (local ? this.locator(local) : undefined);
        this.deps.db.transaction(() => {
          this.deps.transfer.apply(remoteResource ? [remoteResource] : [], object.deleted ? [{
            resourceType: object.resourceType, resourceId: object.resourceId, locator: deletionLocator,
          }] : []);
          const afterApply = this.deps.transfer.list().find((resource) => resourceKey(resource.resourceType, resource.resourceId) === key);
          this.saveResourceState(row.resource_type, row.resource_id, object.revision,
            afterApply ? configurationContentHash(afterApply) : '',
            afterApply ? this.locator(afterApply) : deletionLocator, object.deleted);
        });
      }
      this.deps.db.db.prepare('DELETE FROM sync_conflicts WHERE resource_type=? AND resource_id=?')
        .run(row.resource_type, row.resource_id);
      this.deps.onChanged?.();
      return { remainingConflicts: this.conflictKeys().size, pendingResources: this.pendingResources().length };
    });
  }

  private conflictObject(row: ConflictRow): SyncObject {
    const object = parseConflictObject(row.remote_object);
    if (!object || object.resourceType !== row.resource_type || object.resourceId !== row.resource_id
      || object.workspaceId !== this.requireSession().workspace.id) {
      throw new ShadowEdgeError('E_SYNC_CONFLICT', '冲突记录无法读取，请重新同步后再试；本地配置尚未修改');
    }
    return object;
  }

  async bindCurrentWorkspace(): Promise<LocalConfigurationBindingView> {
    await this.exclusive(() => this.bindExclusive());
    return this.getBindingView();
  }

  private async bindExclusive(): Promise<SyncNowResult> {
      const session = this.requireSession();
      const existing = this.binding();
      if (existing?.status === 'bound' && !existing.unboundAt) {
        return this.syncNowExclusive();
      }
      const state = await this.ensureDeviceKey(session.workspace.id, true);
      const resources = this.deps.transfer.list();
      const previousStaging = this.staging();
      if (state.latestChangeSeq > 0 && !previousStaging) {
        return this.joinAccountWorkspace(state.latestChangeSeq);
      }
      const resumableIdempotencyKey = previousStaging ? this.meta(META_IDEMPOTENCY) : undefined;
      const staging = previousStaging ?? this.createStaging(resources, session.workspace.id);
      const objects = staging.objects;
      const manifestHash = staging.manifestHash;
      const idempotencyKey = resumableIdempotencyKey ?? randomUUID();
      if (!previousStaging) {
        this.deps.db.transaction(() => {
          this.setMeta(META_IDEMPOTENCY, idempotencyKey);
          this.setMeta(META_STAGING, JSON.stringify(staging));
        });
      }
      const binding = await this.deps.auth.authorized<ConfigurationBinding>('/v1/personal-sync/bindings', {
        method: 'POST', body: {
          localWorkspaceId: this.deps.localWorkspaceId, deviceId: session.deviceId, idempotencyKey,
          configSchemaVersion: 1, manifestHash, resourceCounts: this.deps.transfer.counts(),
        },
      });
      if (binding.unboundAt) throw new ShadowEdgeError('E_CONFIGURATION_BIND_CONFLICT', '此绑定已解除，请重新生成绑定请求');
      const snapshot = await this.deps.auth.authorized<{ snapshotId: string }>('/v1/personal-sync/snapshots', {
        method: 'POST', body: { idempotencyKey, expectedBaseChangeSeq: 0, manifestHash, objects },
      });
      const committed = await this.deps.auth.authorized<{ latestChangeSeq: number }>(
        `/v1/personal-sync/snapshots/${snapshot.snapshotId}/commit`, { method: 'POST', body: { manifestHash } },
      );
      const confirmed = await this.deps.auth.authorized<ConfigurationBinding>(
        `/v1/personal-sync/bindings/${binding.id}/confirm`, { method: 'POST', body: { manifestHash } },
      );
      this.deps.db.transaction(() => {
        this.saveBinding(confirmed);
        this.replaceResourceStates(resources, objects, committed.latestChangeSeq, false, staging.contentHashes);
        this.setMeta(META_CHANGE_SEQ, String(committed.latestChangeSeq));
        this.deps.db.db.prepare('DELETE FROM meta WHERE key=?').run(META_STAGING);
        this.markSuccess();
      });
      this.deps.onChanged?.();
      return {
        connection: 'ready', pushed: resources.length, pulled: 0, conflicts: 0,
        latestChangeSeq: committed.latestChangeSeq, syncedAt: new Date().toISOString(),
      };
  }

  /** 首次登录已有账号时按资源合并；同一资源的双向修改才进入冲突队列。 */
  private async joinAccountWorkspace(latestChangeSeq: number): Promise<SyncNowResult> {
    const session = this.requireSession();
    const pulledObjects = await this.pullAll(0);
    const latest = [...this.latestObjects(pulledObjects).values()];
    const pulled = await this.pullChanges(0, false, pulledObjects);
    const idempotencyKey = this.meta(META_IDEMPOTENCY) ?? randomUUID();
    const manifestHash = hashSyncManifest(latest);
    this.setMeta(META_IDEMPOTENCY, idempotencyKey);
    const binding = await this.deps.auth.authorized<ConfigurationBinding>('/v1/personal-sync/bindings', {
      method: 'POST', body: {
        localWorkspaceId: this.deps.localWorkspaceId, deviceId: session.deviceId, idempotencyKey,
        configSchemaVersion: 1, manifestHash, resourceCounts: this.deps.transfer.counts(),
      },
    });
    const confirmed = await this.deps.auth.authorized<ConfigurationBinding>(
      `/v1/personal-sync/bindings/${binding.id}/confirm`, { method: 'POST', body: { manifestHash } },
    );
    this.saveBinding(confirmed);
    const pushed = await this.pushChanges();
    this.markSuccess();
    this.deps.onChanged?.();
    return {
      connection: this.conflictKeys().size > 0 ? 'conflict' : 'ready', pushed, pulled,
      conflicts: this.conflictKeys().size, latestChangeSeq: Math.max(latestChangeSeq, this.changeSeq()),
      syncedAt: new Date().toISOString(),
    };
  }

  async unbindCurrentWorkspace(bindingId: Uuid): Promise<LocalConfigurationBindingView> {
    return this.exclusive(async () => {
      const binding = this.binding();
      if (!binding || binding.id !== bindingId) throw new ShadowEdgeError('E_CONFIGURATION_BIND_NOT_FOUND', '当前工作区绑定不存在');
      await this.deps.auth.authorized(`/v1/personal-sync/bindings/${bindingId}`, { method: 'DELETE' });
      this.deps.db.transaction(() => {
        this.deps.db.db.prepare('DELETE FROM meta WHERE key IN (?,?,?,?,?)').run(META_BINDING, META_IDEMPOTENCY, META_STAGING, META_CHANGE_SEQ, META_LAST_SYNC);
        this.deps.db.db.prepare('DELETE FROM sync_resource_state').run();
        this.deps.db.db.prepare('DELETE FROM sync_conflicts').run();
      });
      this.deps.onChanged?.();
      return this.getBindingView();
    });
  }

  async syncNow(): Promise<SyncNowResult> { return this.exclusive(() => this.syncNowExclusive()) }

  async syncAfterLogin(): Promise<SyncNowResult> {
    try { return await this.syncNow(); }
    catch (error) { this.markError(error); throw error; }
  }

  private async syncNowExclusive(): Promise<SyncNowResult> {
    const session = this.requireSession();
    if (!this.binding()) {
      return this.bindExclusive();
    }
    try {
      await this.ensureDeviceKey(session.workspace.id, false);
      const pulled = await this.pullChanges(this.changeSeq(), false);
      const pushed = await this.pushChanges();
      this.markSuccess();
      this.deps.onChanged?.();
      return {
        connection: this.conflictKeys().size > 0 ? 'conflict' : 'ready', pushed, pulled,
        conflicts: this.conflictKeys().size, latestChangeSeq: this.changeSeq(), syncedAt: new Date().toISOString(),
      };
    } catch (error) {
      this.markError(error);
      throw error;
    }
  }

  async getRecoveryKey(): Promise<SyncRecoveryKeyResult> {
    const session = this.requireSession();
    return {
      recoveryKey: this.deps.keys.recoveryKey(session.workspace.id),
      warning: '请离线保存。恢复密钥可解开全部云端配置，它不是登录密码，也不要发送给其他人。',
    };
  }

  async restore(input: SyncRestoreInput): Promise<SyncRestoreResult> {
    return this.exclusive(async () => {
      const session = this.requireSession();
      if ((await this.deps.activeProfileIds()).length > 0) throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境，再从云端恢复');
      if (this.deps.transfer.list().length > 0 && !input.replaceLocal) {
        throw new ShadowEdgeError('E_SYNC_CONFLICT', '本地与云端均有配置。请备份后明确选择替换本地，系统不会自动合并或清空');
      }
      let state = await this.ensureDeviceKey(session.workspace.id, false, input.recoveryKey);
      if (state.latestChangeSeq === 0) throw new ShadowEdgeError('E_SYNC_NOT_FOUND', '云端暂无已发布配置，本地数据未被修改');
      const pulled = await this.pullAll(0);
      const latest = this.latestObjects(pulled);
      const resources: ConfigurationResourcePayload[] = [];
      const crypto = this.deps.keys.crypto(session.workspace.id);
      for (const object of latest.values()) {
        if (object.deleted) continue;
        resources.push(this.decrypt(object));
      }
      this.deps.transfer.replaceAll(resources);
      const idempotencyKey = randomUUID();
      const manifestHash = hashSyncManifest([...latest.values()]);
      const binding = await this.deps.auth.authorized<ConfigurationBinding>('/v1/personal-sync/bindings', {
        method: 'POST', body: {
          localWorkspaceId: this.deps.localWorkspaceId, deviceId: session.deviceId, idempotencyKey,
          configSchemaVersion: 1, manifestHash, resourceCounts: this.deps.transfer.counts(),
        },
      });
      const confirmed = await this.deps.auth.authorized<ConfigurationBinding>(
        `/v1/personal-sync/bindings/${binding.id}/confirm`, { method: 'POST', body: { manifestHash } },
      );
      this.saveBinding(confirmed);
      this.setMeta(META_IDEMPOTENCY, idempotencyKey);
      this.replaceResourceStates(this.deps.transfer.list(), [...latest.values()], state.latestChangeSeq, true);
      this.setMeta(META_CHANGE_SEQ, String(state.latestChangeSeq));
      this.markSuccess();
      this.deps.onChanged?.();
      return { restored: resources.length, latestChangeSeq: state.latestChangeSeq, restoredAt: new Date().toISOString() };
    });
  }

  private async ensureDeviceKey(workspaceId: Uuid, allowInitialize: boolean, recoveryKey?: string): Promise<SyncDeviceState> {
    let state = await this.deps.auth.authorized<SyncDeviceState>('/v1/personal-sync/state');
    this.cacheDeviceState(state);
    if (state.keyMode === 'account') {
      if (state.keyStatus === 'ready' && this.deps.keys.hasWorkspaceKey(workspaceId)) return state;
      state = await this.deps.auth.authorized<SyncDeviceState>('/v1/personal-sync/devices/current', {
        method: 'PUT', body: { publicKey: this.deps.keys.registrationForExisting(workspaceId).publicKey },
      });
      this.cacheDeviceState(state);
      if (!state.wrappedWorkspaceKey) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '账号服务未返回当前设备的同步授权');
      this.deps.keys.acceptDeviceWrappedKey(workspaceId, state.wrappedWorkspaceKey);
      return state;
    }
    if (state.keyStatus === 'not-initialized') {
      if (!allowInitialize && state.latestChangeSeq > 0) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '请使用恢复密钥授权当前设备');
      state = await this.deps.auth.authorized<SyncDeviceState>('/v1/personal-sync/devices/current', {
        method: 'PUT', body: this.deps.keys.initialize(workspaceId),
      });
      this.cacheDeviceState(state);
    }
    if (state.keyStatus === 'recovery-required') {
      if (this.deps.keys.hasWorkspaceKey(workspaceId)) {
        state = await this.deps.auth.authorized<SyncDeviceState>('/v1/personal-sync/devices/current', {
          method: 'PUT', body: this.deps.keys.registrationForExisting(workspaceId),
        });
        this.cacheDeviceState(state);
      } else {
        if (!state.recoveryWrappedKey) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '云端恢复密钥数据不存在');
        const registration = this.deps.keys.authorizeWithRecovery(workspaceId, state.recoveryWrappedKey, recoveryKey);
        state = await this.deps.auth.authorized<SyncDeviceState>('/v1/personal-sync/devices/current', { method: 'PUT', body: registration });
        this.cacheDeviceState(state);
      }
    }
    return state;
  }

  private async pullChanges(after: number, restoring: boolean, loadedObjects?: SyncObject[]): Promise<number> {
    const objects = loadedObjects ?? await this.pullAll(after);
    if (objects.length === 0) return 0;
    const latest = this.latestObjects(objects);
    const current = new Map(this.deps.transfer.list().map((resource) => [resourceKey(resource.resourceType, resource.resourceId), resource]));
    const states = this.resourceStates();
    const conflicts = this.conflictKeys();
    const accepted: SyncObject[] = [];
    for (const [key, object] of latest) {
      const state = states.get(key);
      const local = current.get(key);
      const locallyChanged = local
        ? !state || state.content_hash !== configurationContentHash(local)
        : Boolean(state && !state.deleted && state.content_hash);
      if (state && object.revision <= state.revision) continue;
      const deletionAlreadyApplied = object.deleted && !local;
      const sameValueAlreadyApplied = !object.deleted && local !== undefined && (() => {
        const remote = this.decrypt(object);
        return remote.resourceType === local.resourceType && remote.resourceId === local.resourceId &&
          configurationContentHash(remote) === configurationContentHash(local);
      })();
      if (locallyChanged && !restoring && !deletionAlreadyApplied && !sameValueAlreadyApplied) {
        this.deps.db.db.prepare('INSERT OR REPLACE INTO sync_conflicts (resource_type,resource_id,remote_object,detected_at) VALUES (?,?,?,?)')
          .run(object.resourceType, object.resourceId, JSON.stringify(object), new Date().toISOString());
        conflicts.add(key);
      } else accepted.push(object);
    }
    if (accepted.some((object) => !object.deleted) && (await this.deps.activeProfileIds()).length > 0) {
      throw new ShadowEdgeError('E_PROFILE_BUSY', '云端有配置更新，请先停止全部环境再应用');
    }
    const resources = accepted.filter((object) => !object.deleted).map((object) => this.decrypt(object));
    const deletions = accepted.filter((object) => object.deleted).map((object) => ({
      resourceType: object.resourceType, resourceId: object.resourceId,
      locator: states.get(resourceKey(object.resourceType, object.resourceId))?.locator ?? this.routeLocator(objects, object),
    }));
    this.deps.db.transaction(() => {
      this.deps.transfer.apply(resources, deletions);
      const afterApply = new Map(this.deps.transfer.list().map((resource) => [resourceKey(resource.resourceType, resource.resourceId), resource]));
      for (const object of accepted) {
        const key = resourceKey(object.resourceType, object.resourceId);
        const local = afterApply.get(key);
        this.saveResourceState(object.resourceType, object.resourceId, object.revision, local ? configurationContentHash(local) : '',
          local ? this.locator(local) : states.get(key)?.locator ?? this.routeLocator(objects, object), object.deleted);
        this.deps.db.db.prepare('DELETE FROM sync_conflicts WHERE resource_type=? AND resource_id=?').run(object.resourceType, object.resourceId);
      }
      this.setMeta(META_CHANGE_SEQ, String(objects.at(-1)?.changeSeq ?? after));
    });
    return accepted.length;
  }

  private async pushChanges(): Promise<number> {
    const session = this.requireSession();
    const pending = this.pendingResources();
    if (pending.length === 0) return 0;
    const baseChangeSeq = this.changeSeq();
    const crypto = this.deps.keys.crypto(session.workspace.id);
    const objects: SyncObjectInput[] = pending.map(({ resource, state, deleted }) => ({
      ...sealSyncObject(crypto, session.workspace.id, resource.resourceType, resource.resourceId, state.revision + 1,
        deleted ? null : resource.value, deleted),
      baseChangeSeq,
    }));
    const result = await this.deps.auth.authorized<{ latestChangeSeq: number }>('/v1/personal-sync/changes', {
      method: 'POST', body: { baseChangeSeq, objects },
    });
    const current = new Map(this.deps.transfer.list().map((resource) => [resourceKey(resource.resourceType, resource.resourceId), resource]));
    this.deps.db.transaction(() => {
      for (const object of objects) {
        const key = resourceKey(object.resourceType, object.resourceId);
        const local = current.get(key);
        this.saveResourceState(object.resourceType, object.resourceId, object.revision, local ? configurationContentHash(local) : '',
          local ? this.locator(local) : pending.find((item) => item.resource.resourceId === object.resourceId)?.state.locator ?? undefined,
          object.deleted);
      }
      this.setMeta(META_CHANGE_SEQ, String(result.latestChangeSeq));
    });
    return objects.length;
  }

  private pendingResources(): Array<{ resource: { resourceType: SyncResourceType; resourceId: Uuid; value: unknown }; state: ResourceState; deleted: boolean }> {
    const current = this.deps.transfer.list();
    const currentMap = new Map(current.map((resource) => [resourceKey(resource.resourceType, resource.resourceId), resource]));
    const states = this.resourceStates();
    const conflicts = this.conflictKeys();
    const pending: Array<{ resource: { resourceType: SyncResourceType; resourceId: Uuid; value: unknown }; state: ResourceState; deleted: boolean }> = [];
    for (const [key, resource] of currentMap) {
      const state = states.get(key);
      if (conflicts.has(key)) continue;
      if (!state || state.content_hash !== configurationContentHash(resource) || state.deleted) {
        pending.push({ resource, state: state ?? emptyState(resource), deleted: false });
      }
    }
    for (const [key, state] of states) {
      if (!currentMap.has(key) && !state.deleted && !conflicts.has(key)) {
        const resource = state.locator && state.resource_type === 'proxy-resource-route'
          ? { resourceType: state.resource_type, resourceId: state.resource_id, value: JSON.parse(state.locator) as unknown }
          : { resourceType: state.resource_type, resourceId: state.resource_id, value: null };
        pending.push({ resource, state, deleted: true });
      }
    }
    return pending;
  }

  private async pullAll(after: number): Promise<SyncObject[]> {
    const objects: SyncObject[] = [];
    let cursor = after;
    do {
      const page = await this.deps.auth.authorized<PullResponse>('/v1/personal-sync/changes', {
        query: { after: String(cursor), limit: '200' },
      });
      objects.push(...page.objects);
      if (!page.hasMore) {
        if (objects.length === 0 && page.nextChangeSeq !== cursor) this.setMeta(META_CHANGE_SEQ, String(page.nextChangeSeq));
        break;
      }
      cursor = page.nextChangeSeq;
    } while (true);
    return objects;
  }

  private latestObjects(objects: SyncObject[]): Map<string, SyncObject> {
    const latest = new Map<string, SyncObject>();
    for (const object of objects) {
      const key = resourceKey(object.resourceType, object.resourceId);
      const previous = latest.get(key);
      if (!previous || object.revision > previous.revision || (object.revision === previous.revision && (object.changeSeq ?? 0) > (previous.changeSeq ?? 0))) latest.set(key, object);
    }
    return latest;
  }

  private decrypt(object: SyncObject): ConfigurationResourcePayload {
    const resource = unsealSyncObject<ConfigurationResourcePayload['value']>(this.deps.keys.crypto(object.workspaceId), object);
    return { resourceType: object.resourceType, resourceId: object.resourceId, value: resource } as ConfigurationResourcePayload;
  }

  private createStaging(resources: ConfigurationResourcePayload[], workspaceId: Uuid): StagedSnapshot {
    const crypto = this.deps.keys.crypto(workspaceId);
    const objects = resources.map((resource) => sealSyncObject(crypto, workspaceId, resource.resourceType, resource.resourceId, 1, resource.value));
    return {
      manifestHash: hashSyncManifest(objects), objects,
      contentHashes: Object.fromEntries(resources.map((resource) => [resourceKey(resource.resourceType, resource.resourceId), configurationContentHash(resource)])),
    };
  }
  private staging(): StagedSnapshot | undefined {
    const raw = this.meta(META_STAGING);
    if (!raw) return undefined;
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value !== 'object' || value === null) return undefined;
      const staged = value as Record<string, unknown>;
      return typeof staged.manifestHash === 'string' && Array.isArray(staged.objects) && typeof staged.contentHashes === 'object' && staged.contentHashes !== null
        ? value as StagedSnapshot : undefined;
    } catch { return undefined; }
  }

  private replaceResourceStates(resources: ConfigurationResourcePayload[], objects: SyncObject[], sequence: number, includeDeleted = false, stagedHashes?: Record<string, string>): void {
    const revisions = new Map(objects.map((object) => [resourceKey(object.resourceType, object.resourceId), object]));
    const current = new Map(resources.map((resource) => [resourceKey(resource.resourceType, resource.resourceId), resource]));
    this.deps.db.transaction(() => {
      this.deps.db.db.prepare('DELETE FROM sync_resource_state').run();
      this.deps.db.db.prepare('DELETE FROM sync_conflicts').run();
      for (const [key, object] of revisions) {
        const local = current.get(key);
        if (!object.deleted || includeDeleted) this.saveResourceState(object.resourceType, object.resourceId, object.revision,
          stagedHashes?.[key] ?? (local ? configurationContentHash(local) : ''), local ? this.locator(local) : undefined, object.deleted);
      }
      this.setMeta(META_CHANGE_SEQ, String(sequence));
    });
  }

  private resourceStates(): Map<string, ResourceState> {
    return new Map(allRows<ResourceState>(this.deps.db.db, 'SELECT * FROM sync_resource_state').map((state) => [resourceKey(state.resource_type, state.resource_id), state]));
  }
  private saveResourceState(type: SyncResourceType, id: string, revision: number, hash: string, locator: string | undefined, deleted: boolean): void {
    this.deps.db.db.prepare(`INSERT INTO sync_resource_state (resource_type,resource_id,revision,content_hash,locator,deleted,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(resource_type,resource_id) DO UPDATE SET revision=excluded.revision,content_hash=excluded.content_hash,
      locator=excluded.locator,deleted=excluded.deleted,updated_at=excluded.updated_at`)
      .run(type, id, revision, hash, locator ?? null, deleted ? 1 : 0, new Date().toISOString());
  }
  private conflictKeys(): Set<string> {
    return new Set(allRows<{ resource_type: SyncResourceType; resource_id: string }>(this.deps.db.db, 'SELECT resource_type,resource_id FROM sync_conflicts')
      .map((row) => resourceKey(row.resource_type, row.resource_id)));
  }
  private locator(resource: ConfigurationResourcePayload): string | undefined {
    return resource.resourceType === 'proxy-resource-route' ? JSON.stringify(resource.value) : undefined;
  }
  private routeLocator(objects: SyncObject[], target: SyncObject): string | undefined {
    if (target.resourceType !== 'proxy-resource-route') return undefined;
    const prior = [...objects].reverse().find((object) => object.resourceType === target.resourceType && object.resourceId === target.resourceId && !object.deleted);
    if (!prior) return undefined;
    try { return JSON.stringify(this.decrypt(prior).value); } catch { return undefined; }
  }

  private requireSession() {
    const session = this.deps.auth.getSession();
    if (!session) throw new ShadowEdgeError('E_AUTH_REQUIRED', '请先登录账号');
    const binding = this.binding();
    if (binding && binding.workspaceId !== session.workspace.id) {
      throw new ShadowEdgeError('E_CONFIGURATION_BOUND_TO_OTHER_USER', '当前本地配置属于另一个账号，已停止同步且不会覆盖本地数据');
    }
    return session;
  }
  private binding(): ConfigurationBinding | undefined {
    const raw = this.meta(META_BINDING);
    if (!raw) return undefined;
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value !== 'object' || value === null) return undefined;
      const binding = value as Record<string, unknown>;
      return typeof binding.id === 'string' && typeof binding.workspaceId === 'string' ? value as ConfigurationBinding : undefined;
    } catch { return undefined; }
  }
  private saveBinding(binding: ConfigurationBinding): void { this.setMeta(META_BINDING, JSON.stringify(binding)) }
  private meta(key: string): string | undefined { return getRow<{ value: string }>(this.deps.db.db, 'SELECT value FROM meta WHERE key=?', key)?.value }
  private setMeta(key: string, value: string): void {
    this.deps.db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }
  private changeSeq(): number { return Number(this.meta(META_CHANGE_SEQ) ?? 0) }
  private markSuccess(): void {
    this.setMeta(META_LAST_SYNC, new Date().toISOString());
    this.deps.db.db.prepare('DELETE FROM meta WHERE key=?').run(META_LAST_ERROR);
  }
  private markError(error: unknown): void { this.setMeta(META_LAST_ERROR, error instanceof Error ? error.message : String(error)) }
  private hasRecoveryKey(workspaceId: Uuid): boolean { try { this.deps.keys.recoveryKey(workspaceId); return true; } catch { return false; } }
  private cacheDeviceState(state: SyncDeviceState): void {
    // 旧服务端没有 keyMode 字段，只可能执行原 recovery 流程。
    this.setMeta(META_KEY_MODE, state.keyMode ?? 'recovery');
    this.setMeta(META_KEY_STATUS, state.keyStatus);
  }
  private cachedKeyMode(): PersonalSyncStatus['keyMode'] {
    const value = this.meta(META_KEY_MODE);
    return value === 'account' || value === 'recovery' ? value : undefined;
  }
  private cachedKeyStatus(): PersonalSyncStatus['keyStatus'] | undefined {
    const value = this.meta(META_KEY_STATUS);
    return value === 'ready' || value === 'recovery-required' || value === 'not-initialized' ? value : undefined;
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation);
    this.operation = result.catch(() => undefined);
    return result;
  }
}

function emptyState(resource: { resourceType: SyncResourceType; resourceId: Uuid }): ResourceState {
  return { resource_type: resource.resourceType, resource_id: resource.resourceId, revision: 0, content_hash: '', locator: null, deleted: 0, updated_at: '' };
}
