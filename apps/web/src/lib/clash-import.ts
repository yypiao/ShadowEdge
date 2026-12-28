import type { ClashVergeNode, CloudProxy } from '@shadowedge/core';

export interface ClashImportItem {
  node: ClashVergeNode;
  existingProxyId?: string;
  label: string;
  isUpdate: boolean;
}

export interface ClashBatchImportPlan {
  toSync: ClashImportItem[];
  skipped: ClashVergeNode[];
}

export interface DuplicateProxyGroup {
  key: string;
  keep: CloudProxy;
  duplicates: CloudProxy[];
}

export interface DuplicateProxySummary {
  duplicateIds: string[];
  groups: DuplicateProxyGroup[];
}

export function normalizeClashNodeName(name: string): string {
  return name.trim();
}

/** 对本机 Clash 返回的节点按规范化名称去重，保留首次出现顺序。 */
export function dedupeClashNodes(nodes: readonly ClashVergeNode[]): ClashVergeNode[] {
  const seen = new Set<string>();
  const result: ClashVergeNode[] = [];
  for (const node of nodes) {
    const key = normalizeClashNodeName(node.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(node);
  }
  return result;
}

/** 查找已同步的同名 Clash 云端代理，若存在重复优先返回已带加密配置且最近更新的记录。 */
export function findExistingClashProxy(
  proxies: readonly CloudProxy[],
  nodeName: string,
): CloudProxy | undefined {
  const target = normalizeClashNodeName(nodeName);
  if (!target) return undefined;
  const matches = proxies.filter(
    (px) => px.provider === 'clash-verge' && normalizeClashNodeName(px.externalRef ?? '') === target,
  );
  if (matches.length <= 1) return matches[0];
  return [...matches].sort((a, b) => {
    if (a.hasSecret !== b.hasSecret) return a.hasSecret ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  })[0];
}

/** 根据已选节点和云端现有代理生成去重后的批量导入计划。 */
export function planClashBatchImport(
  selectedNodes: readonly ClashVergeNode[],
  existingProxies: readonly CloudProxy[],
  options: { skipSynced: boolean },
): ClashBatchImportPlan {
  const uniqueSelected = dedupeClashNodes(selectedNodes);
  const toSync: ClashImportItem[] = [];
  const skipped: ClashVergeNode[] = [];

  for (const node of uniqueSelected) {
    const existing = findExistingClashProxy(existingProxies, node.name);
    if (existing?.hasSecret && options.skipSynced) {
      skipped.push(node);
      continue;
    }
    toSync.push({
      node,
      existingProxyId: existing?.id,
      label: existing?.label ?? `Clash · ${node.name}`,
      isUpdate: Boolean(existing),
    });
  }

  return { toSync, skipped };
}

function proxyDedupeKey(px: CloudProxy, clashOnly: boolean): string | null {
  if (px.source === 'managed') return null;
  if (px.provider === 'clash-verge') {
    const ref = normalizeClashNodeName(px.externalRef ?? '');
    return ref ? `clash-verge:${ref}` : null;
  }
  if (clashOnly) return null;
  const host = px.host.trim().toLowerCase();
  if (!host || px.port <= 0) return null;
  return `manual:${px.protocol}:${host}:${px.port}:${(px.username ?? '').trim()}`;
}

function proxyKeepPriority(px: CloudProxy, boundProxyIds: ReadonlySet<string>): number {
  let score = 0;
  if (boundProxyIds.has(px.id)) score += 1000;
  if (px.hasSecret) score += 100;
  if (px.lastHealth?.reachable) score += 10;
  return score;
}

/**
 * 识别云端代理列表中的重复记录（导入后自动去重 / 一键去重共用）：
 * - 同名 Clash 节点按 externalRef 归组；手动节点按 protocol+host+port+username 归组；
 * - 每组优先保留已绑定环境、已同步加密配置、可达且最新更新的一条；
 * - 已被环境绑定的代理永不列入自动删除名单。
 */
export function findDuplicateCloudProxies(
  proxies: readonly CloudProxy[],
  boundProxyIds: ReadonlySet<string>,
  options?: { clashOnly?: boolean },
): DuplicateProxySummary {
  const clashOnly = options?.clashOnly ?? false;
  const grouped = new Map<string, CloudProxy[]>();

  for (const px of proxies) {
    const key = proxyDedupeKey(px, clashOnly);
    if (!key) continue;
    const list = grouped.get(key);
    if (list) {
      list.push(px);
    } else {
      grouped.set(key, [px]);
    }
  }

  const groups: DuplicateProxyGroup[] = [];
  const duplicateIds: string[] = [];

  for (const [key, list] of grouped.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => {
      const diff = proxyKeepPriority(b, boundProxyIds) - proxyKeepPriority(a, boundProxyIds);
      if (diff !== 0) return diff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    const keep = sorted[0]!;
    const removable = sorted.slice(1).filter((px) => !boundProxyIds.has(px.id));
    if (removable.length === 0) continue;
    groups.push({ key, keep, duplicates: removable });
    for (const dup of removable) {
      duplicateIds.push(dup.id);
    }
  }

  return { duplicateIds, groups };
}
