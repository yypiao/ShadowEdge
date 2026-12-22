import {
  getBackupUpstreamIds,
  getProfileUpstreamIds,
} from '@shadowedge/core/proxy-chain';
import type { BrowserProfile, ProxyCredential } from '@shadowedge/core';

export interface ProxyUsage {
  environmentNames: string[];
  upstreamProxyLabels: string[];
}

type UsageProfile = Pick<BrowserProfile,
  | 'name' | 'deletedAt' | 'proxyId' | 'backupProxyId'
  | 'proxyUpstreamIds' | 'proxyUpstreamId'
  | 'backupProxyUpstreamIds' | 'backupProxyUpstreamId'>;
type UsageProxy = Pick<ProxyCredential, 'id' | 'label' | 'upstreamId'>;

/** 与删除时解除引用保持相同的主链路、备用链路和前置链口径；回收站环境不计入提示。 */
export function summarizeProxyUsage(
  profiles: readonly UsageProfile[],
  proxies: readonly UsageProxy[],
): Map<string, ProxyUsage> {
  const usage = new Map<string, ProxyUsage>();
  for (const proxy of proxies) {
    usage.set(proxy.id, { environmentNames: [], upstreamProxyLabels: [] });
  }

  for (const profile of profiles) {
    if (profile.deletedAt) continue;
    const proxyIds = new Set([
      profile.proxyId,
      profile.backupProxyId,
      ...getProfileUpstreamIds(profile),
      ...getBackupUpstreamIds(profile),
    ].filter((id): id is string => Boolean(id)));
    for (const proxyId of proxyIds) {
      usage.get(proxyId)?.environmentNames.push(profile.name);
    }
  }

  for (const proxy of proxies) {
    if (proxy.upstreamId) usage.get(proxy.upstreamId)?.upstreamProxyLabels.push(proxy.label);
  }
  return usage;
}
