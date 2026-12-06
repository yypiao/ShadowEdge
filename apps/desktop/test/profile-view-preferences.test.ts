import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasRecentUse, initialProfileSortMode, parseProfileSortMode, sortProfiles, type SortableProfile,
} from '../src/renderer/pages/profile-view-preferences.js';

function profile(id: string, name: string, lastUsedAt?: string): SortableProfile {
  return { id, name, lastUsedAt };
}

describe('环境视图排序偏好', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('只接受受支持的排序值，异常值回退手动顺序', () => {
    expect(parseProfileSortMode('recent')).toBe('recent');
    expect(parseProfileSortMode('name')).toBe('name');
    expect(parseProfileSortMode('manual')).toBe('manual');
    expect(parseProfileSortMode('unknown')).toBe('manual');
    expect(parseProfileSortMode(null)).toBe('manual');
  });

  it('最近使用按时间倒序，从未启动和无效时间排在后面', () => {
    const profiles = [
      profile('a', '较早', '2026-12-01T08:00:00.000Z'),
      profile('b', '从未'),
      profile('c', '最新', '2026-12-04T08:00:00.000Z'),
      profile('d', '无效', 'not-a-date'),
    ];
    const sorted = sortProfiles(profiles, 'recent');
    expect(sorted.map((item) => item.id)).toEqual(['c', 'a', 'b', 'd']);
    expect(profiles.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('名称排序支持中文和数字，不修改原数组', () => {
    const profiles = [profile('a', '环境10'), profile('b', '环境2'), profile('c', '英国')];
    expect(sortProfiles(profiles, 'name').map((item) => item.id)).toEqual(['b', 'a', 'c']);
    expect(profiles.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('只有有效最近使用时间才算有打开记录，缺失和异常时间会被排除', () => {
    expect(hasRecentUse(profile('a', '有效', '2026-12-04T08:00:00.000Z'))).toBe(true);
    expect(hasRecentUse(profile('b', '从未'))).toBe(false);
    expect(hasRecentUse(profile('c', '无效', 'not-a-date'))).toBe(false);
  });

  it('手动排序直接保留仓库顺序', () => {
    const profiles = [profile('a', 'B'), profile('b', 'A')];
    expect(sortProfiles(profiles, 'manual')).toBe(profiles);
  });

  it('从本地存储初始化，读取不可用时回退手动排序', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => 'name' } });
    expect(initialProfileSortMode()).toBe('name');

    vi.stubGlobal('window', {
      localStorage: { getItem: () => { throw new Error('storage blocked'); } },
    });
    expect(initialProfileSortMode()).toBe('manual');
  });
});
