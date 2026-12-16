import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  ConfigurationResourceCounts, ConfigurationResourcePayload, ProfileGroup, ProxyResourceRoute, Uuid, WorkspaceBackupResourcePayload,
} from '@shadowedge/core';
import type { ProfileRepository } from './profile-repository.js';
import type { ProxyRepository } from './proxy-repository.js';
import type { AccountRepository } from './account-repository.js';
import type { GroupRepository } from './group-repository.js';
import type { RpaRepository } from './rpa-repository.js';
import type { ShadowEdgeDb } from './db.js';

export interface ConfigurationTransferDeps {
  db: ShadowEdgeDb;
  profileRepo: ProfileRepository;
  proxyRepo: ProxyRepository;
  accountRepo: AccountRepository;
  groupRepo: GroupRepository;
  rpaRepo: RpaRepository;
  profilesDir: string;
  localWorkspaceId: Uuid;
}

export function configurationContentHash(resource: { value: unknown }): string {
  return createHash('sha256').update(JSON.stringify(resource.value)).digest('hex');
}

/** 稳定的同步资源标识只暴露哈希结果，不泄露代理路由主机名。 */
export function routeResourceId(route: ProxyResourceRoute): Uuid {
  const hex = createHash('sha256').update(`${route.profileId}:${route.scheme}:${route.host}:${route.port}`).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export class ConfigurationTransfer {
  constructor(private readonly deps: ConfigurationTransferDeps) {}

  list(): ConfigurationResourcePayload[] {
    const profiles = this.deps.profileRepo.list();
    const resources: ConfigurationResourcePayload[] = [];
    for (const credential of this.deps.proxyRepo.list()) {
      resources.push({ resourceType: 'proxy', resourceId: credential.id, value: {
        credential: { ...credential, upstreamId: undefined }, password: this.deps.proxyRepo.reveal(credential.id),
      } });
    }
    for (const group of this.deps.groupRepo.list()) resources.push({ resourceType: 'profile-group', resourceId: group.id, value: group });
    for (const profile of profiles) {
      resources.push({ resourceType: 'profile', resourceId: profile.id, value: profile });
      for (const credential of this.deps.accountRepo.list(profile.id)) {
        const revealed = this.deps.accountRepo.reveal(credential.id);
        resources.push({ resourceType: 'account-credential', resourceId: credential.id, value: revealed });
      }
      for (const route of this.deps.profileRepo.listProxyResourceRoutes(profile.id)) {
        resources.push({ resourceType: 'proxy-resource-route', resourceId: routeResourceId(route), value: route });
      }
    }
    for (const workflow of this.deps.rpaRepo.listWorkflows()) resources.push({ resourceType: 'rpa-workflow', resourceId: workflow.id, value: workflow });
    for (const schedule of this.deps.rpaRepo.listSchedules()) {
      resources.push({
        resourceType: 'rpa-schedule', resourceId: schedule.workflowId,
        value: { schedule, inputs: this.deps.rpaRepo.getScheduleInputs(schedule.workflowId) },
      });
    }
    return resources.sort((a, b) => `${a.resourceType}:${a.resourceId}`.localeCompare(`${b.resourceType}:${b.resourceId}`));
  }

  listForBackup(): WorkspaceBackupResourcePayload[] {
    const resources: WorkspaceBackupResourcePayload[] = this.list();
    for (const account of this.deps.accountRepo.listAll()) {
      for (const credential of this.deps.accountRepo.passkeys.list(account.id)) {
        resources.push({
          resourceType: 'passkey-credential',
          resourceId: credential.id,
          value: { credential, material: this.deps.accountRepo.passkeys.reveal(credential.id) },
        });
      }
    }
    return resources.sort((a, b) => `${a.resourceType}:${a.resourceId}`.localeCompare(`${b.resourceType}:${b.resourceId}`));
  }

  counts(): ConfigurationResourceCounts {
    return {
      profiles: this.deps.profileRepo.list().length,
      proxies: this.deps.proxyRepo.list().length,
      profileGroups: this.deps.groupRepo.list().length,
      rpaWorkflows: this.deps.rpaRepo.listWorkflows().length,
    };
  }

  apply(resources: WorkspaceBackupResourcePayload[], deletions: Array<Pick<WorkspaceBackupResourcePayload, 'resourceType' | 'resourceId'> & { locator?: string }>): void {
    this.deps.db.transaction(() => {
      // 删除放在正文应用后，便于同一批次的引用更新先落到新资源。
      for (const resource of resources) this.applyOne(resource);
      for (const deletion of deletions) this.deleteOne(deletion);
    });
  }

  replaceAll(resources: WorkspaceBackupResourcePayload[]): void {
    this.deps.db.transaction(() => {
      for (const profile of this.deps.profileRepo.list()) this.deps.profileRepo.delete(profile.id);
      for (const proxy of this.deps.proxyRepo.list()) this.deps.proxyRepo.delete(proxy.id);
      for (const group of this.deps.groupRepo.list()) this.deps.groupRepo.delete(group.id);
      for (const workflow of this.deps.rpaRepo.listWorkflows()) this.deps.rpaRepo.deleteWorkflow(workflow.id);
      const ordered = [...resources].sort((a, b) => order(a.resourceType) - order(b.resourceType));
      for (const resource of ordered) this.applyOne(resource);
    });
  }

  private applyOne(resource: WorkspaceBackupResourcePayload): void {
    switch (resource.resourceType) {
      case 'proxy':
        this.deps.proxyRepo.upsert({ ...resource.value.credential, upstreamId: undefined,
          workspaceId: this.deps.localWorkspaceId, password: resource.value.password });
        break;
      case 'profile-group': {
        const group = resource.value;
        this.deps.groupRepo.save({ id: group.id, name: group.name, color: group.color }, group.id);
        this.deps.db.db.prepare('UPDATE profile_groups SET org_id=?,created_at=?,updated_at=?,workspace_id=? WHERE id=?')
          .run(group.orgId, group.createdAt, group.updatedAt, this.deps.localWorkspaceId, group.id);
        break;
      }
      case 'profile': {
        const profile = resource.value;
        // 云端更新可能在环境运行中到达：保留内核持有的实时状态与现有数据目录。
        // 状态由浏览器退出回调统一回写；存储目录不能改指尚未 materialize 的标准路径，否则下次启动会丢失登录态。
        const existing = this.deps.profileRepo.list().find((item) => item.id === profile.id);
        this.deps.profileRepo.save({
          ...profile,
          workspaceId: this.deps.localWorkspaceId,
          status: existing?.status ?? 'idle',
          storage: existing?.storage ?? { userDataDir: join(this.deps.profilesDir, profile.id) },
        });
        break;
      }
      case 'account-credential':
        this.deps.accountRepo.upsert({
          ...resource.value.credential, id: resource.resourceId,
          password: resource.value.password, totpSecret: resource.value.totpSecret,
        });
        this.deps.db.db.prepare('UPDATE account_credentials SET created_at=?,updated_at=? WHERE id=?')
          .run(resource.value.credential.createdAt, resource.value.credential.updatedAt, resource.resourceId);
        break;
      case 'passkey-credential':
        this.deps.accountRepo.passkeys.restore(resource.value.credential, resource.value.material);
        break;
      case 'rpa-workflow':
        this.deps.rpaRepo.saveWorkflow(resource.value);
        break;
      case 'rpa-schedule':
        this.deps.db.db.prepare('DELETE FROM rpa_schedules WHERE workflow_id=?').run(resource.resourceId);
        this.deps.rpaRepo.saveSchedule(resource.value.schedule, resource.value.inputs);
        break;
      case 'proxy-resource-route':
        this.deps.profileRepo.saveProxyResourceRoute(resource.value);
        break;
    }
  }

  private deleteOne(resource: Pick<WorkspaceBackupResourcePayload, 'resourceType' | 'resourceId'> & { locator?: string }): void {
    switch (resource.resourceType) {
      case 'profile': this.deps.profileRepo.delete(resource.resourceId); break;
      case 'proxy': this.deps.proxyRepo.delete(resource.resourceId); break;
      case 'profile-group':
        this.deps.profileRepo.clearGroup(resource.resourceId);
        this.deps.groupRepo.delete(resource.resourceId);
        break;
      case 'account-credential': this.deps.accountRepo.delete(resource.resourceId); break;
      case 'passkey-credential': this.deps.accountRepo.passkeys.delete(resource.resourceId); break;
      case 'rpa-workflow': this.deps.rpaRepo.deleteWorkflow(resource.resourceId); break;
      case 'rpa-schedule': this.deps.db.db.prepare('DELETE FROM rpa_schedules WHERE workflow_id=?').run(resource.resourceId); break;
      case 'proxy-resource-route': {
        const route = resource.locator ? JSON.parse(resource.locator) as ProxyResourceRoute : undefined;
        if (route) this.deps.profileRepo.deleteProxyResourceRoute(route);
        break;
      }
    }
  }
}

function order(type: WorkspaceBackupResourcePayload['resourceType']): number {
  return ['proxy', 'profile-group', 'profile', 'account-credential', 'passkey-credential', 'rpa-workflow', 'rpa-schedule', 'proxy-resource-route'].indexOf(type);
}
