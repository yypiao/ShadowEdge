import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROFILE_PAGE_SIZE,
  clampProfilePage,
  initialProfilePageSize,
  paginateProfiles,
  parseProfilePageSize,
  profilePageItems,
} from '../src/renderer/pages/profile-pagination.js';

describe('环境列表分页', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('只接受支持的每页数量，异常值和存储不可用时回退 25', () => {
    expect(parseProfilePageSize('10')).toBe(10);
    expect(parseProfilePageSize('50')).toBe(50);
    expect(parseProfilePageSize('100')).toBe(100);
    expect(parseProfilePageSize('25')).toBe(25);
    expect(parseProfilePageSize('20')).toBe(DEFAULT_PROFILE_PAGE_SIZE);

    vi.stubGlobal('window', { localStorage: { getItem: () => '50' } });
    expect(initialProfilePageSize()).toBe(50);
    vi.stubGlobal('window', {
      localStorage: { getItem: () => { throw new Error('blocked'); } },
    });
    expect(initialProfilePageSize()).toBe(25);
  });

  it('切片当前页并返回准确范围，超出范围的页码自动收敛', () => {
    const profiles = Array.from({ length: 23 }, (_, index) => index + 1);
    expect(paginateProfiles(profiles, 2, 10)).toMatchObject({
      page: 2, pageCount: 3, start: 10, end: 20, total: 23, items: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    });
    expect(paginateProfiles(profiles, 9, 10)).toMatchObject({
      page: 3, start: 20, end: 23, items: [21, 22, 23],
    });
    expect(clampProfilePage(0, 23, 10)).toBe(1);
    expect(clampProfilePage(Number.NaN, 23, 10)).toBe(1);
    expect(paginateProfiles([], 3, 10)).toMatchObject({ page: 1, pageCount: 1, items: [], start: 0, end: 0 });
  });

  it('长列表保留首尾和当前页附近页码，并在两侧折叠', () => {
    expect(profilePageItems(1, 1)).toEqual([1]);
    expect(profilePageItems(3, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(profilePageItems(5, 10)).toEqual([
      1, 'ellipsis-left', 4, 5, 6, 'ellipsis-right', 10,
    ]);
    expect(profilePageItems(1, 10)).toEqual([1, 2, 'ellipsis-right', 10]);
    expect(profilePageItems(10, 10)).toEqual([1, 'ellipsis-left', 9, 10]);
  });
});
