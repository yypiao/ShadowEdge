import type { BrowserProfile } from '@shadowedge/core';

export type ProfileSortMode = 'manual' | 'recent' | 'name';
export type SortableProfile = Pick<BrowserProfile, 'id' | 'name' | 'lastUsedAt'>;

export const PROFILE_SORT_STORAGE_KEY = 'shadowedge:profile-sort';
export const PROFILE_SORT_MODES: readonly ProfileSortMode[] = ['manual', 'recent', 'name'];
export const PROFILE_SORT_LABELS: Record<ProfileSortMode, string> = {
  manual: '手动排序',
  recent: '最近使用',
  name: '环境名称',
};

export function parseProfileSortMode(value: string | null): ProfileSortMode {
  return value === 'recent' || value === 'name' ? value : 'manual';
}

export function initialProfileSortMode(): ProfileSortMode {
  try {
    return parseProfileSortMode(window.localStorage.getItem(PROFILE_SORT_STORAGE_KEY));
  } catch {
    return 'manual';
  }
}

function usedTimestamp(profile: Pick<SortableProfile, 'lastUsedAt'>): number {
  if (!profile.lastUsedAt) return 0;
  const timestamp = Date.parse(profile.lastUsedAt);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

export function hasRecentUse(profile: Pick<SortableProfile, 'lastUsedAt'>): boolean {
  return usedTimestamp(profile) > 0;
}

function compareNames(left: SortableProfile, right: SortableProfile): number {
  return left.name.localeCompare(right.name, 'zh-CN', { numeric: true }) || left.id.localeCompare(right.id);
}

/** 手动顺序是独立持久化数据；切换到其他视图排序时不能改写它。 */
export function sortProfiles<T extends SortableProfile>(profiles: T[], mode: ProfileSortMode): T[] {
  if (mode === 'manual') return profiles;
  return [...profiles].sort((left, right) => {
    if (mode === 'name') return compareNames(left, right);
    const byUsed = usedTimestamp(right) - usedTimestamp(left);
    return byUsed || compareNames(left, right);
  });
}
