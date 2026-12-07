import { describe, expect, it } from 'vitest';
import type { PlatformPolicy } from '@shadowedge/core';
import {
  matchesPlatformFilter,
  parsePlatformFilterOptionValue,
  platformFilterOptionValue,
  summarizePlatformFilters,
} from '../src/renderer/pages/profile-platform-filters.js';

const policies: PlatformPolicy[] = [
  { tag: 'amazon', label: 'Amazon', sites: [] },
  { tag: 'tiktok', label: 'TikTok Shop', sites: [] },
];

describe('平台筛选', () => {
  it('按平台匹配，未设置平台可单独筛选，空条件显示全部', () => {
    const profile = { platformTag: 'Amazon' };
    expect(matchesPlatformFilter(profile, '')).toBe(true);
    expect(matchesPlatformFilter(profile, 'amazon')).toBe(true);
    expect(matchesPlatformFilter(profile, null)).toBe(false);
    expect(matchesPlatformFilter({}, null)).toBe(true);
  });

  it('合并大小写不同的同一平台，并保留策略目录中的显示名称', () => {
    const summary = summarizePlatformFilters([
      { platformTag: 'amazon' },
      { platformTag: 'Amazon' },
      { platformTag: 'tiktok' },
      {},
    ], policies);
    expect(summary.unassignedCount).toBe(1);
    expect(summary.options).toEqual([
      { key: 'amazon', label: 'Amazon', count: 2 },
      { key: 'tiktok', label: 'TikTok Shop', count: 1 },
    ]);
  });

  it('已保存但当前数量为零的平台仍保留在选项中', () => {
    const summary = summarizePlatformFilters([{ platformTag: 'tiktok' }], policies, 'amazon');
    expect(summary.options.find((option) => option.key === 'amazon')?.count).toBe(0);
  });

  it('平台下拉值与筛选条件可安全往返', () => {
    expect(parsePlatformFilterOptionValue(platformFilterOptionValue(''))).toBe('');
    expect(parsePlatformFilterOptionValue(platformFilterOptionValue(null))).toBeNull();
    expect(parsePlatformFilterOptionValue(platformFilterOptionValue('amazon'))).toBe('amazon');
    expect(parsePlatformFilterOptionValue('tag:Custom')).toBe('custom');
  });
});
