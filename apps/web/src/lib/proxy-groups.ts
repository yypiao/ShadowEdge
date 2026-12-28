import type { CloudProxy } from '@shadowedge/core';

export type ProxyCategory = 'purchased' | 'byo' | 'imported';

export interface ProxyCategoryMeta {
  key: ProxyCategory;
  title: string;
  subtitle: string;
  emptyHint: string;
}

export const PROXY_CATEGORY_METAS: readonly ProxyCategoryMeta[] = [
  {
    key: 'purchased',
    title: '购买的',
    subtitle: '平台托管 IP',
    emptyHint: '暂无已购买的托管 IP，点击右侧可快速购买。',
  },
  {
    key: 'byo',
    title: '自有的',
    subtitle: '手动添加的自有代理',
    emptyHint: '暂无自有代理，点击右侧可手动添加 HTTP / SOCKS5 等代理。',
  },
  {
    key: 'imported',
    title: '导入的',
    subtitle: '从本机 Clash 导入的节点',
    emptyHint: '暂无导入的代理节点，点击右侧可从本机 Clash 批量导入。',
  },
];

export function classifyProxyCategory(px: Pick<CloudProxy, 'source' | 'provider'>): ProxyCategory {
  if (px.source === 'managed') return 'purchased';
  if (px.provider === 'clash-verge') return 'imported';
  return 'byo';
}

export interface GroupedProxies<T> extends ProxyCategoryMeta {
  items: T[];
}

export function groupProxiesByCategory<T extends { px: Pick<CloudProxy, 'source' | 'provider'> }>(
  items: readonly T[],
): GroupedProxies<T>[] {
  const buckets: Record<ProxyCategory, T[]> = {
    purchased: [],
    byo: [],
    imported: [],
  };
  for (const item of items) {
    buckets[classifyProxyCategory(item.px)].push(item);
  }
  return PROXY_CATEGORY_METAS.map((meta) => ({
    ...meta,
    items: buckets[meta.key],
  }));
}
