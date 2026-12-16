import { randomUUID } from 'node:crypto';
import { ShadowEdgeError } from '@shadowedge/core';
import type {
  ConfigurationBinding, ConfigurationResourcePayload, LocalConfigurationBindingView,
  PersonalSyncStatus, SyncNowResult, SyncObject, SyncObjectInput,
  SyncDeviceState, SyncRestoreInput, SyncRestoreResult, SyncResourceType, Uuid,
} from '@shadowedge/core';
import { hashSyncManifest, sealSyncObject, unsealSyncObject } from '@shadowedge/sync';
import { SYNC_REQUEST_RETRIES, type AuthClient } from './auth-client.js';
import type { ConfigurationTransfer } from './configuration-transfer.js';
import { configurationContentHash } from './configuration-transfer.js';
import type { WorkspaceKeys } from './workspace-keys.js';
import { allRows, getRow, type ShadowEdgeDb } from './db.js';
import { PersonalSyncScheduler, type PersonalSyncSchedulerOptions } from './personal-sync-scheduler.js';

interface ResourceState {
  resource_type: SyncResourceType; resource_id: string; revision: number; content_hash: string;
  locator: string | null; deleted: number; updated_at: string;
}
interface StagedSnapshot { manifestHash: string; objects: SyncObject[]; contentHashes: Record<string, string> }
interface PullResponse { objects: SyncObject[]; nextChangeSeq: number; hasMore: boolean }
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
const META_LAST_ERROR_KIND = 'personal_sync_last_error_kind';
const resourceKey = (type: SyncResourceType, id: string): string => `${type}:${id}`;

export class PersonalSyncService {
  private operation: Promise<unknown> = Promise.resolve();

  private readonly scheduler: PersonalSyncScheduler;

  constructor(private readonly deps: PersonalSyncDeps, options: PersonalSyncSchedulerOptions = {}) {
    this.scheduler = new PersonalSyncScheduler({
      hasSession: () => Boolean(this.deps.auth.getSession()),
      syncNow: (syncOptions) => this.syncNow(syncOptions),
      onStateChanged: () => this.deps.onChanged?.(),
    }, options);
  }

  startAutoSync(): void { this.scheduler.start(); }

  stopAutoSync(): void { this.scheduler.stop(); }

  /**
   * 同步端点全部幂等：绑定/快照带 idempotencyKey，changes 与设备注册由乐观版本号保护，
   * 重复请求要么返回同一结果，要么产生可由对账收敛的冲突；因此网络层失败可安全重试。
   */
  private authorized<T>(path: string, options: { method?: string; body?: unknown; query?: Record<string, string> } = {}): Promise<T> {
    return this.deps.auth.authorized<T>(path, { ...options, retries: SYNC_REQUEST_RETRIES });
  }

  /** 仅在配置事务成功提交后调用；同步本身或运行时状态变化不应触发。 */
  notifyLocalChange(): void { this.scheduler.notifyLocalChange(); }

  sessionEnded(): void { this.scheduler.sessionEnded(); }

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
    const lastError = this.meta(META_LAST_ERROR);
    const lastErrorKind = lastError
      ? this.meta(META_LAST_ERROR_KIND) === 'action' ? 'action' : 'network'
      : undefined;
    return {
      localWorkspaceId: this.deps.localWorkspaceId,
      connection: this.conflictKeys().size > 0 ? 'conflict' : lastError
        ? lastErrorKind === 'action' ? 'error' : 'offline'
        : binding && workspaceId ? 'ready' : 'local-only',
      binding, bindingView: this.getBindingView(),
      keyStatus: workspaceId && this.deps.keys.hasWorkspaceKey(workspaceId) ? 'ready' : 'not-initialized',
      latestChangeSeq: this.changeSeq(), pendingResources: this.pendingResources().length,
      conflictCount: this.conflictKeys().size,
      lastSyncedAt: this.meta(META_LAST_SYNC), lastError, lastErrorKind,
    };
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
      const state = await this.ensureDeviceKey(session.workspace.id);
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
      const binding = await this.authorized<ConfigurationBinding>('/v1/personal-sync/bindings', {
        method: 'POST', body: {
          localWorkspaceId: this.deps.localWorkspaceId, deviceId: session.deviceId, idempotencyKey,
          configSchemaVersion: 1, manifestHash, resourceCounts: this.deps.transfer.counts(),
        },
      });
      if (binding.unboundAt) throw new ShadowEdgeError('E_CONFIGURATION_BIND_CONFLICT', '此绑定已解除，请重新生成绑定请求');
      const snapshot = await this.authorized<{ snapshotId: string }>('/v1/personal-sync/snapshots', {
        method: 'POST', body: { idempotencyKey, expectedBaseChangeSeq: 0, manifestHash, objects },
      });
      const committed = await this.authorized<{ latestChangeSeq: number }>(
        `/v1/personal-sync/snapshots/${snapshot.snapshotId}/commit`, { method: 'POST', body: { manifestHash } },
      );
      const confirmed = await this.authorized<ConfigurationBinding>(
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

  /** 首次登录已有账号时合并不同资源；同一资源以云端版本为准。 */
  private async joinAccountWorkspace(latestChangeSeq: number): Promise<SyncNowResult> {
    const session = this.requireSession();
    const pulledObjects = await this.pullAll(0);
    const latest = [...this.latestObjects(pulledObjects).values()];
    const pulled = await this.pullChanges(0, pulledObjects);
    const idempotencyKey = this.meta(META_IDEMPOTENCY) ?? randomUUID();
    const manifestHash = hashSyncManifest(latest);
    this.setMeta(META_IDEMPOTENCY, idempotencyKey);
    const binding = await this.authorized<ConfigurationBinding>('/v1/personal-sync/bindings', {
      method: 'POST', body: {
        localWorkspaceId: this.deps.localWorkspaceId, deviceId: session.deviceId, idempotencyKey,
        configSchemaVersion: 1, manifestHash, resourceCounts: this.deps.transfer.counts(),
      },
    });
    const confirmed = await this.authorized<ConfigurationBinding>(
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
      await this.authorized(`/v1/personal-sync/bindings/${bindingId}`, { method: 'DELETE' });
      this.deps.db.transaction(() => {
        this.deps.db.db.prepare('DELETE FROM meta WHERE key IN (?,?,?,?,?,?,?)').run(
          META_BINDING, META_IDEMPOTENCY, META_STAGING, META_CHANGE_SEQ, META_LAST_SYNC,
          META_LAST_ERROR, META_LAST_ERROR_KIND,
        );
        this.deps.db.db.prepare('DELETE FROM sync_resource_state').run();
        this.deps.db.db.prepare('DELETE FROM sync_conflicts').run();
      });
      this.deps.onChanged?.();
      return this.getBindingView();
    });
  }

  async syncNow(options: { full?: boolean } = {}): Promise<SyncNowResult> {
    const result = await this.exclusive(() => this.syncNowExclusive(options));
    this.scheduler.resetRetries();
    return result;
  }

  async syncAfterLogin(): Promise<SyncNowResult> {
    try {
      return await this.syncNow({ full: true });
    } catch (error) {
      this.markError(error);
      this.scheduler.scheduleLoginRetry();
      this.deps.onChanged?.();
      throw error;
    }
  }

  private async syncNowExclusive(options: { full?: boolean } = {}): Promise<SyncNowResult> {
    const session = this.requireSession();
    try {
      if (!this.binding()) return await this.bindExclusive();
      await this.ensureDeviceKey(session.workspace.id);
      // 全量对账与旧版冲突都从 0 重放；常规变更只读取新序列。
      const after = options.full || this.conflictKeys().size > 0 ? 0 : this.changeSeq();
      const pulled = await this.pullChanges(after);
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

  async restore(input: SyncRestoreInput): Promise<SyncRestoreResult> {
    return this.exclusive(async () => {
      const session = this.requireSession();
      if ((await this.deps.activeProfileIds()).length > 0) throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境，再从云端恢复');
      if (this.deps.transfer.list().length > 0 && !input.replaceLocal) {
        throw new ShadowEdgeError('E_SYNC_CONFLICT', '本地与云端均有配置。请备份后明确选择替换本地，系统不会自动合并或清空');
      }
      const state = await this.ensureDeviceKey(session.workspace.id);
      if (state.latestChangeSeq === 0) throw new ShadowEdgeError('E_SYNC_NOT_FOUND', '云端暂无已发布配置，本地数据未被修改');
      const pulled = await this.pullAll(0);
      const latest = this.latestObjects(pulled);
      const resources: ConfigurationResourcePayload[] = [];
      for (const object of latest.values()) {
        if (object.deleted) continue;
        resources.push(this.decrypt(object));
      }
      this.deps.transfer.replaceAll(resources);
      const idempotencyKey = randomUUID();
      const manifestHash = hashSyncManifest([...latest.values()]);
      const binding = await this.authorized<ConfigurationBinding>('/v1/personal-sync/bindings', {
        method: 'POST', body: {
          localWorkspaceId: this.deps.localWorkspaceId, deviceId: session.deviceId, idempotencyKey,
          configSchemaVersion: 1, manifestHash, resourceCounts: this.deps.transfer.counts(),
        },
      });
      const confirmed = await this.authorized<ConfigurationBinding>(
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

  private async ensureDeviceKey(workspaceId: Uuid): Promise<SyncDeviceState> {
    let state = await this.authorized<SyncDeviceState>('/v1/personal-sync/state');
    if (state.keyStatus === 'ready' && this.deps.keys.hasWorkspaceKey(workspaceId)) return state;
    const registration = this.deps.keys.registrationForExisting(workspaceId);
    state = await this.authorized<SyncDeviceState>('/v1/personal-sync/devices/current', {
      method: 'PUT', body: registration,
    });
    if (!state.wrappedWorkspaceKey) {
      throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '账号服务未返回当前设备的同步授权，请重置旧版测试工作区后重试');
    }
    this.deps.keys.acceptDeviceWrappedKey(workspaceId, state.wrappedWorkspaceKey);
    return state;
  }

  private async pullChanges(after: number, loadedObjects?: SyncObject[]): Promise<number> {
    const objects = loadedObjects ?? await this.pullAll(after);
    if (objects.length === 0) {
      this.deps.db.db.prepare('DELETE FROM sync_conflicts').run();
      return 0;
    }
    const latest = this.latestObjects(objects);
    const states = this.resourceStates();
    const accepted: SyncObject[] = [];
    for (const [key, object] of latest) {
      const state = states.get(key);
      if (state && object.revision <= state.revision) continue;
      // 开发阶段采用云端优先：较新的云端 revision 直接覆盖本地未上传修改。
      accepted.push(object);
    }
    if (accepted.length === 0) {
      this.deps.db.db.prepare('DELETE FROM sync_conflicts').run();
      this.setMeta(META_CHANGE_SEQ, String(objects.at(-1)?.changeSeq ?? after));
      return 0;
    }
    // 只有运行中环境自身的 profile 变更需要停机：指纹、内核等字段的交互式编辑同样禁止运行中修改；
    // 交互入口也禁止把运行中环境移入回收站或永久删除，云端硬删会让仍在运行的浏览器直接从列表消失。
    // 代理、分组、凭据、自动化与资源路由只落库、下次启动生效，运行中应用不会扰动正在使用的浏览器。
    const activeIds = new Set(await this.deps.activeProfileIds());
    const blocked = accepted.filter((object) =>
      object.resourceType === 'profile' && activeIds.has(object.resourceId));
    if (blocked.length > 0) {
      const blockedSet = new Set(blocked);
      const applied = accepted.filter((object) => !blockedSet.has(object));
      if (applied.length > 0) this.applyPulledObjects(objects, applied, states, after, false);
      // 被挡住的 profile 不推进 revision 与游标；停止对应环境后的下一轮同步会重新拉取并应用。
      const names = this.profileNames(blocked.map((object) => object.resourceId));
      const kind = blocked.some((object) => object.deleted) ? '配置变更（含删除）' : '配置更新';
      throw new ShadowEdgeError(
        'E_PROFILE_BUSY',
        `云端有运行中环境（${names}）的${kind}，请停止对应环境后再同步；其他配置已应用`,
      );
    }
    this.applyPulledObjects(objects, accepted, states, after, true);
    return accepted.length;
  }

  /** 落库已接受的云端对象；advanceCursor 为 false 时保留游标与冲突，供部分应用后的下一轮重试。 */
  private applyPulledObjects(
    allObjects: SyncObject[], accepted: SyncObject[], states: Map<string, ResourceState>,
    fallbackSeq: number, advanceCursor: boolean,
  ): void {
    const resources = accepted.filter((object) => !object.deleted).map((object) => this.decrypt(object));
    const deletions = accepted.filter((object) => object.deleted).map((object) => ({
      resourceType: object.resourceType, resourceId: object.resourceId,
      locator: states.get(resourceKey(object.resourceType, object.resourceId))?.locator ?? this.routeLocator(allObjects, object),
    }));
    this.deps.db.transaction(() => {
      this.deps.transfer.apply(resources, deletions);
      const afterApply = new Map(this.deps.transfer.list().map((resource) => [resourceKey(resource.resourceType, resource.resourceId), resource]));
      for (const object of accepted) {
        const key = resourceKey(object.resourceType, object.resourceId);
        const local = afterApply.get(key);
        this.saveResourceState(object.resourceType, object.resourceId, object.revision, local ? configurationContentHash(local) : '',
          local ? this.locator(local) : states.get(key)?.locator ?? this.routeLocator(allObjects, object), object.deleted);
      }
      if (advanceCursor) {
        // 未被接受的冲突记录只可能是已过期的共同基线，不再阻塞后续上传。
        this.deps.db.db.prepare('DELETE FROM sync_conflicts').run();
        this.setMeta(META_CHANGE_SEQ, String(allObjects.at(-1)?.changeSeq ?? fallbackSeq));
      }
    });
  }

  private profileNames(ids: Uuid[]): string {
    const nameById = new Map(this.deps.transfer.list()
      .filter((resource): resource is Extract<ConfigurationResourcePayload, { resourceType: 'profile' }> => resource.resourceType === 'profile')
      .map((resource) => [resource.resourceId, resource.value.name]));
    return ids.map((id) => nameById.get(id) ?? id).join('、');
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
    const result = await this.authorized<{ latestChangeSeq: number }>('/v1/personal-sync/changes', {
      method: 'POST', body: { baseChangeSeq, objects },
    });
    const pendingByKey = new Map(pending.map((item) => [
      resourceKey(item.resource.resourceType, item.resource.resourceId), item,
    ]));
    this.deps.db.transaction(() => {
      for (const object of objects) {
        const key = resourceKey(object.resourceType, object.resourceId);
        const pendingItem = pendingByKey.get(key);
        if (!pendingItem) continue;
        // 哈希必须对应本次已提交的正文。网络等待期间发生的新修改要继续保持 dirty，
        // 不能用响应返回后的最新本地值覆盖基线，否则会漏传最后一次修改。
        const contentHash = object.deleted ? '' : configurationContentHash(pendingItem.resource);
        this.saveResourceState(object.resourceType, object.resourceId, object.revision, contentHash,
          object.deleted ? pendingItem.state.locator ?? undefined : this.locator(pendingItem.resource),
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
    const pending: Array<{ resource: { resourceType: SyncResourceType; resourceId: Uuid; value: unknown }; state: ResourceState; deleted: boolean }> = [];
    for (const [key, resource] of currentMap) {
      const state = states.get(key);
      if (!state || state.content_hash !== configurationContentHash(resource) || state.deleted) {
        pending.push({ resource, state: state ?? emptyState(resource), deleted: false });
      }
    }
    for (const [key, state] of states) {
      if (!currentMap.has(key) && !state.deleted) {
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
      const page = await this.authorized<PullResponse>('/v1/personal-sync/changes', {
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
  private locator(resource: { resourceType: SyncResourceType; value: unknown }): string | undefined {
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
    this.deps.db.db.prepare('DELETE FROM meta WHERE key IN (?,?)').run(META_LAST_ERROR, META_LAST_ERROR_KIND);
  }
  private markError(error: unknown): void {
    this.setMeta(META_LAST_ERROR, error instanceof Error ? error.message : String(error));
    const network = error instanceof ShadowEdgeError && error.code === 'E_AUTH_SERVICE_UNAVAILABLE';
    this.setMeta(META_LAST_ERROR_KIND, network ? 'network' : 'action');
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
