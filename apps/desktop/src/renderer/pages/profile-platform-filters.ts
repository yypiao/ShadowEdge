import type { BrowserProfile, PlatformPolicy } from '@shadowedge/core';

export type PlatformFilterTag = string | null;

export interface PlatformFilterOption {
  /** 归一化后的平台标识，用于筛选和持久化。 */
  key: string;
  label: string;
  count: number;
}

export interface PlatformFilterSummary {
  options: PlatformFilterOption[];
  unassignedCount: number;
}

type PlatformProfile = Pick<BrowserProfile, 'platformTag'>;

export function platformKey(tag: string | undefined): string {
  return tag?.trim().toLocaleLowerCase() ?? '';
}

export function matchesPlatformFilter(
  profile: PlatformProfile,
  filter: PlatformFilterTag,
): boolean {
  if (filter === '') return true;
  const key = platformKey(profile.platformTag);
  return filter === null ? key === '' : key === filter;
}

export function summarizePlatformFilters(
  profiles: readonly PlatformProfile[],
  policies: readonly PlatformPolicy[],
  selectedTag: PlatformFilterTag = '',
): PlatformFilterSummary {
  const counts = new Map<string, number>();
  let unassignedCount = 0;
  for (const profile of profiles) {
    const key = platformKey(profile.platformTag);
    if (!key) {
      unassignedCount += 1;
      continue;
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const options = [...counts.entries()].map(([key, count]) => ({
    key,
    label: policies.find((policy) => platformKey(policy.tag) === key)?.label ?? key,
    count,
  }));
  if (selectedTag) {
    const key = platformKey(selectedTag);
    if (key && !counts.has(key)) {
      options.push({
        key,
        label: policies.find((policy) => platformKey(policy.tag) === key)?.label ?? key,
        count: 0,
      });
    }
  }
  options.sort((left, right) => left.label.localeCompare(right.label, 'zh-CN') ||
    left.key.localeCompare(right.key));
  return { options, unassignedCount };
}

const ALL_OPTION = 'all';
const UNASSIGNED_OPTION = 'unassigned';

export function platformFilterOptionValue(filter: PlatformFilterTag): string {
  if (filter === '') return ALL_OPTION;
  if (filter === null) return UNASSIGNED_OPTION;
  return `tag:${filter}`;
}

export function parsePlatformFilterOptionValue(value: string): PlatformFilterTag {
  if (value === UNASSIGNED_OPTION) return null;
  if (value.startsWith('tag:')) return platformKey(value.slice(4));
  return '';
}
