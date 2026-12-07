import type {
  BrowserStorageState,
  ConfigurationResourcePayload,
  PasskeyCredentialInfo,
  ProfileGroup,
  ProxyCredential,
  Uuid,
  WorkspaceBackupResourcePayload,
  WorkspaceBackupSummary,
} from '@shadowedge/core';
import { LOCAL_BACKUP_PROXY_ID, ShadowEdgeError } from '@shadowedge/core';
import {
  isBackupAccount,
  isBackupProxy,
  isBackupSchedule,
  isBackupWorkflow,
  isBrowserProfile,
  isProxyResourceRoute,
  isStorageState,
} from './profile-backup.js';
import { routeResourceId } from './configuration-transfer.js';
import { parsePasskeyMaterial } from './passkey-repository.js';

export interface WorkspaceLoginState {
  profileId: Uuid;
  state: BrowserStorageState;
}

export interface WorkspaceBackupPayload {
  resources: WorkspaceBackupResourcePayload[];
  loginStates: WorkspaceLoginState[];
}

export function summarizeWorkspaceBackup(payload: WorkspaceBackupPayload): WorkspaceBackupSummary {
  const summary: WorkspaceBackupSummary = {
    profileCount: 0,
    proxyCount: 0,
    groupCount: 0,
    accountCount: 0,
    passkeyCount: 0,
    workflowCount: 0,
    scheduleCount: 0,
    routeCount: 0,
    loginStateCount: payload.loginStates.length,
    cookieCount: payload.loginStates.reduce((total, item) => total + item.state.cookies.length, 0),
  };
  for (const resource of payload.resources) {
    if (resource.resourceType === 'profile') summary.profileCount += 1;
    if (resource.resourceType === 'proxy') summary.proxyCount += 1;
    if (resource.resourceType === 'profile-group') summary.groupCount += 1;
    if (resource.resourceType === 'account-credential') summary.accountCount += 1;
    if (resource.resourceType === 'passkey-credential') summary.passkeyCount += 1;
    if (resource.resourceType === 'rpa-workflow') summary.workflowCount += 1;
    if (resource.resourceType === 'rpa-schedule') summary.scheduleCount += 1;
    if (resource.resourceType === 'proxy-resource-route') summary.routeCount += 1;
  }
  return summary;
}

export function parseWorkspaceBackupPayload(value: unknown): WorkspaceBackupPayload {
  if (!isRecord(value) || !Array.isArray(value.resources) || value.resources.length > 100000 ||
    !Array.isArray(value.loginStates) || value.loginStates.length > 10000) invalid('备份载荷结构无效');
  const resources = value.resources.map(parseResource);
  const loginStates = value.loginStates.map(parseLoginState);
  validateRelations(resources, loginStates);
  return { resources, loginStates };
}

function parseResource(value: unknown, index: number): WorkspaceBackupResourcePayload {
  if (!isRecord(value) || typeof value.resourceType !== 'string' ||
    typeof value.resourceId !== 'string' || !value.resourceId) invalid(`第 ${index + 1} 项资源标识无效`);
  const { resourceId } = value;
  switch (value.resourceType) {
    case 'profile':
      if (!isBrowserProfile(value.value) || value.value.id !== resourceId || value.value.deletedAt !== undefined) invalid('环境资源无效');
      return { resourceType: 'profile', resourceId, value: value.value };
    case 'proxy':
      if (!isProxyEnvelope(value.value) || value.value.credential.id !== resourceId) invalid('代理资源无效');
      return { resourceType: 'proxy', resourceId, value: value.value };
    case 'profile-group':
      if (!isProfileGroup(value.value) || value.value.id !== resourceId) invalid('分组资源无效');
      return { resourceType: 'profile-group', resourceId, value: value.value };
    case 'account-credential':
      if (!isAccountEnvelope(value.value) || value.value.credential.id !== resourceId) invalid('账号资源无效');
      return { resourceType: 'account-credential', resourceId, value: value.value };
    case 'passkey-credential': {
      if (!isRecord(value.value) || !isPasskeyInfo(value.value.credential) || value.value.credential.id !== resourceId) {
        invalid('Passkey 管理元数据无效');
      }
      try {
        const material = parsePasskeyMaterial(value.value.material);
        if (material.rpId !== value.value.credential.rpId || material.signCount !== value.value.credential.signCount) {
          invalid('Passkey 密文与管理元数据不一致');
        }
        return { resourceType: 'passkey-credential', resourceId, value: { credential: value.value.credential, material } };
      } catch (error) {
        if (error instanceof ShadowEdgeError && error.code === 'E_BACKUP_INVALID') throw error;
        invalid('Passkey 完整凭据无效');
      }
      break;
    }
    case 'rpa-workflow':
      if (!isBackupWorkflow(value.value) || value.value.id !== resourceId) invalid('自动化工作流资源无效');
      return { resourceType: 'rpa-workflow', resourceId, value: value.value };
    case 'rpa-schedule':
      if (!isBackupSchedule(value.value) || value.value.schedule.workflowId !== resourceId) invalid('定时任务资源无效');
      return { resourceType: 'rpa-schedule', resourceId, value: value.value };
    case 'proxy-resource-route':
      if (!isProxyResourceRoute(value.value) || routeResourceId(value.value) !== resourceId) invalid('固定路由资源无效');
      return { resourceType: 'proxy-resource-route', resourceId, value: value.value };
    default:
      return invalid('备份包含不支持的资源类型');
  }
}

function parseLoginState(value: unknown, index: number): WorkspaceLoginState {
  if (!isRecord(value) || typeof value.profileId !== 'string' || !value.profileId ||
    !isStorageState(value.state)) invalid(`第 ${index + 1} 项登录态无效`);
  return { profileId: value.profileId, state: value.state };
}

function validateRelations(resources: WorkspaceBackupResourcePayload[], states: WorkspaceLoginState[]): void {
  const keys = new Set<string>();
  const profiles = new Set<Uuid>();
  const proxies = new Set<Uuid>();
  const groups = new Set<Uuid>();
  const accounts = new Map<Uuid, Uuid>();
  const workflows = new Set<Uuid>();
  for (const resource of resources) {
    const key = `${resource.resourceType}:${resource.resourceId}`;
    if (keys.has(key)) invalid('备份包含重复资源');
    keys.add(key);
    if (resource.resourceType === 'profile') profiles.add(resource.resourceId);
    if (resource.resourceType === 'account-credential') accounts.set(resource.resourceId, resource.value.credential.profileId);
    if (resource.resourceType === 'proxy') proxies.add(resource.resourceId);
    if (resource.resourceType === 'profile-group') groups.add(resource.resourceId);
    if (resource.resourceType === 'rpa-workflow') workflows.add(resource.resourceId);
  }
  for (const resource of resources) {
    if (resource.resourceType === 'profile') {
      const profile = resource.value;
      if (profile.groupId && !groups.has(profile.groupId)) invalid('环境引用了不存在的分组');
      for (const proxyId of [
        profile.proxyId,
        ...(profile.proxyUpstreamIds ?? (profile.proxyUpstreamId ? [profile.proxyUpstreamId] : [])),
        profile.backupProxyId,
        ...(profile.backupProxyUpstreamIds ??
          (profile.backupProxyUpstreamId ? [profile.backupProxyUpstreamId] : [])),
      ]) {
        if (proxyId && proxyId !== LOCAL_BACKUP_PROXY_ID && !proxies.has(proxyId)) invalid('环境引用了不存在的代理');
      }
    }
    if (resource.resourceType === 'account-credential' && !profiles.has(resource.value.credential.profileId)) {
      invalid('账号凭据引用了不存在的环境');
    }
    if (resource.resourceType === 'passkey-credential') {
      const { credential, material } = resource.value;
      if (accounts.get(credential.accountId) !== credential.profileId || !profiles.has(credential.profileId)) {
        invalid('Passkey 与账号或环境的归属不一致');
      }
      if (material.userName !== credential.userName || material.userDisplayName !== credential.userDisplayName) {
        invalid('Passkey 用户元数据不一致');
      }
    }
    if (resource.resourceType === 'rpa-schedule') {
      if (!workflows.has(resource.value.schedule.workflowId) ||
        resource.value.schedule.profileIds.some((id) => !profiles.has(id))) invalid('定时任务的引用关系无效');
    }
    if (resource.resourceType === 'proxy-resource-route' && !profiles.has(resource.value.profileId)) {
      invalid('固定路由引用了不存在的环境');
    }
  }
  const stateProfiles = new Set<Uuid>();
  for (const item of states) {
    if (!profiles.has(item.profileId) || stateProfiles.has(item.profileId)) invalid('登录态与环境归属不一致');
    stateProfiles.add(item.profileId);
  }
}

function isProxyEnvelope(value: unknown): value is { credential: ProxyCredential; password?: string } {
  return isRecord(value) && isBackupProxy(value.credential) &&
    (value.password === undefined || typeof value.password === 'string');
}

function isAccountEnvelope(value: unknown): value is Extract<ConfigurationResourcePayload, { resourceType: 'account-credential' }>['value'] {
  if (!isRecord(value) || !isRecord(value.credential) ||
    (value.totpSecret !== undefined && typeof value.totpSecret !== 'string')) return false;
  return isBackupAccount({
    ...value.credential,
    password: value.password,
    totpSecret: value.totpSecret,
  });
}

function isPasskeyInfo(value: unknown): value is PasskeyCredentialInfo {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.accountId === 'string' && value.accountId.length > 0 &&
    typeof value.profileId === 'string' && value.profileId.length > 0 &&
    typeof value.rpId === 'string' && value.rpId.length > 0 && value.rpId.length <= 253 &&
    (value.userName === undefined || typeof value.userName === 'string') &&
    (value.userDisplayName === undefined || typeof value.userDisplayName === 'string') &&
    typeof value.signCount === 'number' && Number.isSafeInteger(value.signCount) && value.signCount >= 0 &&
    (value.lastUsedAt === undefined || (typeof value.lastUsedAt === 'string' && Number.isFinite(Date.parse(value.lastUsedAt)))) &&
    typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt));
}

function isProfileGroup(value: unknown): value is ProfileGroup {
  return isRecord(value) && typeof value.id === 'string' && typeof value.orgId === 'string' &&
    typeof value.name === 'string' && value.name.trim().length > 0 && value.name.length <= 80 &&
    (value.color === undefined || (typeof value.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.color))) &&
    typeof value.createdAt === 'string' && typeof value.updatedAt === 'string';
}

function invalid(message: string): never {
  throw new ShadowEdgeError('E_BACKUP_INVALID', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
