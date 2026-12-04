import { SYNC_RESOURCE_TYPES } from '@shadowedge/core';
import type {
  ConfigurationResourcePayload, SyncConflictVersion, SyncObject, SyncResourceType,
} from '@shadowedge/core';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isResourceType(value: unknown): value is SyncResourceType {
  return typeof value === 'string' && SYNC_RESOURCE_TYPES.some((type) => type === value);
}

/** 冲突密文由本机写入；读取时仍恢复完整结构，避免损坏行进入解密或覆盖流程。 */
export function parseConflictObject(raw: string): SyncObject | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  const value = record(parsed);
  const envelope = record(value?.envelope);
  if (!value || !envelope || !isResourceType(value.resourceType)
    || typeof value.workspaceId !== 'string' || typeof value.resourceId !== 'string'
    || typeof value.revision !== 'number' || typeof value.deleted !== 'boolean'
    || (value.changeSeq !== undefined && typeof value.changeSeq !== 'number')
    || typeof envelope.ciphertext !== 'string' || typeof envelope.wrappedKey !== 'string'
    || typeof envelope.iv !== 'string' || typeof envelope.payloadHash !== 'string'
    || typeof envelope.keyVersion !== 'number' || typeof envelope.schemaVersion !== 'number') return undefined;
  return {
    workspaceId: value.workspaceId,
    resourceType: value.resourceType,
    resourceId: value.resourceId,
    revision: value.revision,
    changeSeq: value.changeSeq,
    deleted: value.deleted,
    envelope: {
      ciphertext: envelope.ciphertext,
      wrappedKey: envelope.wrappedKey,
      iv: envelope.iv,
      payloadHash: envelope.payloadHash,
      keyVersion: envelope.keyVersion,
      schemaVersion: envelope.schemaVersion,
    },
  };
}

export function localConflictVersion(resource: ConfigurationResourcePayload | undefined): SyncConflictVersion {
  if (!resource) {
    return { deleted: true, readable: true, name: '已删除', detail: '本机当前没有这项配置' };
  }
  return describeResource(resource);
}

export function remoteConflictVersion(object: SyncObject, decrypt: () => ConfigurationResourcePayload): SyncConflictVersion {
  if (object.deleted) {
    return { deleted: true, readable: true, name: '已删除', detail: '云端当前没有这项配置' };
  }
  try {
    return describeResource(decrypt());
  } catch {
    return {
      deleted: false, readable: false, name: '无法读取云端版本',
      detail: '请先恢复同步密钥；仍可保留本机版本',
    };
  }
}

function describeResource(resource: ConfigurationResourcePayload): SyncConflictVersion {
  const base = { deleted: false, readable: true };
  switch (resource.resourceType) {
    case 'profile':
      return { ...base, name: resource.value.name, detail: resource.value.platformTag || '浏览器环境', updatedAt: resource.value.updatedAt };
    case 'proxy': {
      const proxy = resource.value.credential;
      const detail = proxy.provider === 'clash-verge' && proxy.externalRef
        ? `Clash Verge · ${proxy.externalRef}`
        : `${proxy.protocol.toUpperCase()} · ${proxy.host}:${proxy.port}`;
      return { ...base, name: proxy.label, detail };
    }
    case 'profile-group':
      return { ...base, name: resource.value.name, detail: '环境分组', updatedAt: resource.value.updatedAt };
    case 'account-credential': {
      const account = resource.value.credential;
      return {
        ...base, name: account.label,
        detail: `${account.username || '未填写用户名'} · ${account.origin}`,
        updatedAt: account.updatedAt,
      };
    }
    case 'rpa-workflow':
      return {
        ...base, name: resource.value.name,
        detail: `${Object.keys(resource.value.graph.nodes ?? {}).length} 个自动化节点`,
        updatedAt: resource.value.updatedAt,
      };
    case 'rpa-schedule': {
      const schedule = resource.value.schedule;
      return {
        ...base, name: '自动化定时任务',
        detail: `每 ${schedule.intervalMinutes} 分钟 · ${schedule.enabled ? '已启用' : '已停用'}`,
        updatedAt: schedule.updatedAt,
      };
    }
    case 'proxy-resource-route': {
      const route = resource.value;
      return {
        ...base, name: `${route.host}:${route.port}`,
        detail: `${route.scheme.toUpperCase()} · 仅使用备用出口`,
        updatedAt: route.updatedAt,
      };
    }
  }
}
