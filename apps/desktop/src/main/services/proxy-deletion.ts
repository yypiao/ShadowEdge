import type { BrowserProfile, Uuid } from '@shadowedge/core';
import { getBackupUpstreamIds, getProfileUpstreamIds } from '@shadowedge/core';

export interface DetachedProxyProfile {
  profile: BrowserProfile;
  changed: boolean;
  /** 备用出口被删除时，依赖备用线路的固定资源规则也必须失效。 */
  backupExitRemoved: boolean;
}

/** 删除代理不能留下悬空引用；只移除目标节点，其余前置仍按原顺序保留。 */
export function detachProxyFromProfile(
  profile: BrowserProfile,
  proxyId: Uuid,
  updatedAt: string,
): DetachedProxyProfile {
  const primaryExitRemoved = profile.proxyId === proxyId;
  const backupExitRemoved = profile.backupProxyId === proxyId;
  const primaryUpstreamIds = primaryExitRemoved
    ? []
    : getProfileUpstreamIds(profile).filter((id) => id !== proxyId);
  const backupUpstreamIds = backupExitRemoved
    ? []
    : getBackupUpstreamIds(profile).filter((id) => id !== proxyId);
  const changed = primaryExitRemoved || backupExitRemoved ||
    primaryUpstreamIds.length !== getProfileUpstreamIds(profile).length ||
    backupUpstreamIds.length !== getBackupUpstreamIds(profile).length;

  if (!changed) return { profile, changed: false, backupExitRemoved: false };

  return {
    changed: true,
    backupExitRemoved,
    profile: {
      ...profile,
      proxyId: primaryExitRemoved ? undefined : profile.proxyId,
      proxyUpstreamIds: primaryUpstreamIds,
      proxyUpstreamId: primaryUpstreamIds.at(-1),
      backupProxyId: backupExitRemoved ? undefined : profile.backupProxyId,
      backupProxyUpstreamIds: backupUpstreamIds,
      backupProxyUpstreamId: backupUpstreamIds.at(-1),
      proxyFailover: backupExitRemoved ? undefined : profile.proxyFailover,
      updatedAt,
    },
  };
}
