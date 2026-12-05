import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROFILE_COLUMNS,
  decodeProfileColumns,
  hasNonDefaultProfileColumns,
  initialProfileColumns,
  parseProfileColumns,
  persistProfileColumns,
  sameProfileColumns,
} from '../src/renderer/pages/profile-table-preferences.js';

describe('环境表格列偏好', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('缺少或部分缺少配置时使用默认列，接受合法布尔值', () => {
    expect(parseProfileColumns(undefined)).toEqual(DEFAULT_PROFILE_COLUMNS);
    expect(parseProfileColumns({ route: false })).toEqual({
      ...DEFAULT_PROFILE_COLUMNS, route: false,
    });
    expect(parseProfileColumns({ route: 'no' })).toBeNull();
    expect(parseProfileColumns(null)).toBeNull();
  });

  it('损坏的本地 JSON 和存储不可用时回退默认列', () => {
    expect(decodeProfileColumns(null)).toEqual(DEFAULT_PROFILE_COLUMNS);
    expect(decodeProfileColumns('{bad')).toEqual(DEFAULT_PROFILE_COLUMNS);
    expect(decodeProfileColumns(JSON.stringify({ status: false }))).toEqual({
      ...DEFAULT_PROFILE_COLUMNS, status: false,
    });

    vi.stubGlobal('window', {
      localStorage: { getItem: () => { throw new Error('blocked'); } },
    });
    expect(initialProfileColumns()).toEqual(DEFAULT_PROFILE_COLUMNS);
  });

  it('比较列配置并识别非默认视图，写入失败由页面降级为会话偏好', () => {
    const hidden = { ...DEFAULT_PROFILE_COLUMNS, platform: false };
    expect(sameProfileColumns(hidden, { ...hidden })).toBe(true);
    expect(sameProfileColumns(hidden, DEFAULT_PROFILE_COLUMNS)).toBe(false);
    expect(hasNonDefaultProfileColumns(DEFAULT_PROFILE_COLUMNS)).toBe(false);
    expect(hasNonDefaultProfileColumns(hidden)).toBe(true);

    vi.stubGlobal('window', {
      localStorage: { setItem: () => { throw new Error('quota'); } },
    });
    expect(persistProfileColumns(hidden)).toBe(false);
  });
});
