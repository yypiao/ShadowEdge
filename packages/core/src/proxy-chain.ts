import type { BrowserProfile, Uuid } from './types.js';
import { ShadowEdgeError } from './errors.js';
import { DIRECT_PROXY_ID, MAX_PROXY_CHAIN_NODES } from './proxy.js';

/** 哨兵 ID：表示前置代理动态跟随当前电脑的系统代理（不落云端固定凭据，跨机自动读取本机系统代理）。 */
export const SYSTEM_UPSTREAM_PROXY_ID = '__system_proxy__';

export function isSystemUpstreamProxyId(id: string | undefined): boolean {
  return id === SYSTEM_UPSTREAM_PROXY_ID;
}

/**
 * 前置链统一按“流量入口 → 靠近出口的前一跳”排序，出口单独存放在 proxyId。
 * 旧记录只有 proxyUpstreamId；读取时把它视为唯一前置，避免升级后断链。
 */
export function getProfileUpstreamIds(
  profile: Pick<BrowserProfile, 'proxyUpstreamIds' | 'proxyUpstreamId'>,
): Uuid[] {
  if (profile.proxyUpstreamIds !== undefined) return [...profile.proxyUpstreamIds];
  return profile.proxyUpstreamId ? [profile.proxyUpstreamId] : [];
}

export function getBackupUpstreamIds(
  profile: Pick<BrowserProfile, 'backupProxyUpstreamIds' | 'backupProxyUpstreamId'>,
): Uuid[] {
  if (profile.backupProxyUpstreamIds !== undefined) return [...profile.backupProxyUpstreamIds];
  return profile.backupProxyUpstreamId ? [profile.backupProxyUpstreamId] : [];
}

/** 校验跨进程传入的链路数组；存在性与主备冲突由主进程仓储继续检查。 */
export function normalizeUpstreamIds(value: unknown): Uuid[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') value = [value];
  if (!Array.isArray(value)) {
    throw new ShadowEdgeError('E_PROXY_INVALID', '代理前置链必须是节点 ID 或节点 ID 数组');
  }
  const ids: Uuid[] = [];
  const seen = new Set<Uuid>();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item === DIRECT_PROXY_ID) {
      throw new ShadowEdgeError('E_PROXY_INVALID', '代理前置链包含无效节点');
    }
    if (seen.has(item)) {
      throw new ShadowEdgeError('E_PROXY_INVALID', '同一代理节点不能在前置链中重复出现');
    }
    seen.add(item);
    ids.push(item);
  }
  if (ids.length >= MAX_PROXY_CHAIN_NODES) {
    throw new ShadowEdgeError(
      'E_PROXY_INVALID',
      `每条代理链最多 ${MAX_PROXY_CHAIN_NODES} 个节点（含出口）`,
    );
  }
  return ids;
}

/** 旧探针/测试只认识单前置；多跳时才传数组，避免无意义地改变既有调用记录。 */
export function compatUpstreamSelection(ids: Uuid[]): Uuid | Uuid[] | undefined {
  if (ids.length === 0) return undefined;
  return ids.length === 1 ? ids[0] : ids;
}

/** 同时写入新数组和旧单前置字段，让尚未升级的展示/同步消费者继续读到最近出口的一跳。 */
export function upstreamFields(ids: Uuid[]): {
  proxyUpstreamIds: Uuid[];
  proxyUpstreamId?: Uuid;
} {
  return {
    proxyUpstreamIds: [...ids],
    proxyUpstreamId: ids.at(-1),
  };
}

export function backupUpstreamFields(ids: Uuid[]): {
  backupProxyUpstreamIds: Uuid[];
  backupProxyUpstreamId?: Uuid;
} {
  return {
    backupProxyUpstreamIds: [...ids],
    backupProxyUpstreamId: ids.at(-1),
  };
}

/** 兼容只传 proxyUpstreamId 的旧调用；同时传数组时以数组为准。 */
export function selectedUpstreamIds(input: {
  proxyUpstreamIds?: Uuid[];
  proxyUpstreamId?: Uuid;
}): Uuid[] {
  if (input.proxyUpstreamIds !== undefined) return normalizeUpstreamIds(input.proxyUpstreamIds);
  return input.proxyUpstreamId ? normalizeUpstreamIds([input.proxyUpstreamId]) : [];
}
