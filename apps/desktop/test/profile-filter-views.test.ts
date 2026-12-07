import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_PROFILE_FILTERS,
  decodeSavedProfileViews,
  hasProfileFilters,
  hasSavableProfileView,
  matchesSavedProfileView,
  loadSavedProfileViews,
  persistSavedProfileViews,
  validateProfileViewName,
  type ProfileFilters,
  type SavedProfileView,
} from '../src/renderer/pages/profile-filter-views.js';
import { defaultProfileColumns } from '../src/renderer/pages/profile-table-preferences.js';
import { DEFAULT_PROFILE_PAGE_SIZE } from '../src/renderer/pages/profile-pagination.js';

const filters: ProfileFilters = {
  keyword: 'Amazon',
  groupId: 'group-1',
  tag: '美区',
  platformTag: 'amazon',
  favoritesOnly: true,
  recentOnly: false,
};

function view(overrides: Partial<SavedProfileView> = {}): SavedProfileView {
  return {
    id: 'view-1',
    name: '美区 Amazon 星标',
    filters,
    sortMode: 'recent',
    columns: defaultProfileColumns(),
    pageSize: DEFAULT_PROFILE_PAGE_SIZE,
    ...overrides,
  };
}

describe('常用环境筛选视图', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('判断当前条件是否可保存及是否匹配已存视图', () => {
    expect(hasProfileFilters(EMPTY_PROFILE_FILTERS)).toBe(false);
    expect(hasProfileFilters({ ...EMPTY_PROFILE_FILTERS, keyword: '  ' })).toBe(false);
    expect(hasProfileFilters({ ...EMPTY_PROFILE_FILTERS, favoritesOnly: true })).toBe(true);
    expect(hasProfileFilters({ ...EMPTY_PROFILE_FILTERS, recentOnly: true })).toBe(true);
    expect(hasProfileFilters({ ...EMPTY_PROFILE_FILTERS, platformTag: 'amazon' })).toBe(true);
    expect(hasProfileFilters({ ...EMPTY_PROFILE_FILTERS, platformTag: null })).toBe(true);
    expect(hasSavableProfileView(EMPTY_PROFILE_FILTERS, 'manual')).toBe(false);
    expect(hasSavableProfileView(EMPTY_PROFILE_FILTERS, 'name')).toBe(true);
    expect(hasSavableProfileView(EMPTY_PROFILE_FILTERS, 'manual', {
      ...defaultProfileColumns(), route: false,
    })).toBe(true);
    expect(hasSavableProfileView(EMPTY_PROFILE_FILTERS, 'manual', defaultProfileColumns(), 50)).toBe(true);

    const saved = view();
    expect(matchesSavedProfileView(saved, filters, 'recent')).toBe(true);
    expect(matchesSavedProfileView(saved, { ...filters, keyword: 'eBay' }, 'recent')).toBe(false);
    expect(matchesSavedProfileView(saved, { ...filters, recentOnly: true }, 'recent')).toBe(false);
    expect(matchesSavedProfileView(saved, { ...filters, platformTag: 'tiktok' }, 'recent')).toBe(false);
    expect(matchesSavedProfileView(saved, filters, 'manual')).toBe(false);
    expect(matchesSavedProfileView(saved, filters, 'recent', {
      ...defaultProfileColumns(), status: false,
    })).toBe(false);
    expect(matchesSavedProfileView(saved, filters, 'recent', defaultProfileColumns(), 50)).toBe(false);
  });

  it('校验名称长度、非法控制字符和重复名称，重命名时排除自身', () => {
    const saved = [view()];
    expect(validateProfileViewName('  美区 Amazon 星标  ', saved, 'view-1')).toBeNull();
    expect(validateProfileViewName('美区 amazon 星标', saved)).toContain('同名');
    expect(validateProfileViewName('   ', saved)).toContain('1–30');
    expect(validateProfileViewName('a'.repeat(31), saved)).toContain('1–30');
    expect(validateProfileViewName('bad\nname', saved)).toContain('可见字符');
  });

  it('读取合法视图并修复异常排序值', () => {
    const valid = view();
    const decoded = decodeSavedProfileViews(JSON.stringify([
      valid,
      { ...valid, id: 'view-2', name: '仅星标', filters: { ...EMPTY_PROFILE_FILTERS, favoritesOnly: true }, sortMode: 'unknown' },
    ]));
    expect(decoded.invalid).toBe(false);
    expect(decoded.views).toHaveLength(2);
    expect(decoded.views[1]).toMatchObject({ name: '仅星标', sortMode: 'manual' });
  });

  it('旧视图缺少列配置时显示全部可选列，损坏的列配置不会进入列表', () => {
    const legacy = { ...view(), columns: undefined };
    const decoded = decodeSavedProfileViews(JSON.stringify([legacy]));
    expect(decoded.invalid).toBe(false);
    expect(decoded.views[0]?.columns).toEqual(defaultProfileColumns());

    const invalid = decodeSavedProfileViews(JSON.stringify([
      view({ columns: { ...defaultProfileColumns(), route: 'yes' } }),
    ]));
    expect(invalid.views).toEqual([]);
  });

  it('最近打开条件可保存，旧视图缺少该条件时默认关闭，异常类型会被拒绝', () => {
    const recent = view({
      name: '最近打开',
      filters: { ...EMPTY_PROFILE_FILTERS, recentOnly: true },
      sortMode: 'recent',
    });
    const decoded = decodeSavedProfileViews(JSON.stringify([recent]));
    expect(decoded.invalid).toBe(false);
    expect(decoded.views[0]?.filters.recentOnly).toBe(true);

    const legacy = view({ filters: EMPTY_PROFILE_FILTERS });
    const oldFilters = { ...legacy.filters } as Partial<ProfileFilters>;
    delete oldFilters.recentOnly;
    const legacyDecoded = decodeSavedProfileViews(JSON.stringify([
      { ...legacy, filters: oldFilters },
    ]));
    expect(legacyDecoded.views[0]?.filters.recentOnly).toBe(false);

    const invalid = decodeSavedProfileViews(JSON.stringify([
      { ...recent, filters: { ...recent.filters, recentOnly: 'yes' } },
    ]));
    expect(invalid.views).toEqual([]);
    expect(invalid.invalid).toBe(true);
  });

  it('平台条件可保存，旧视图缺少该字段时显示全部平台', () => {
    const unassigned = view({
      name: '未设置平台',
      filters: { ...EMPTY_PROFILE_FILTERS, platformTag: null },
    });
    expect(decodeSavedProfileViews(JSON.stringify([unassigned])).views[0]?.filters.platformTag).toBeNull();

    const legacyFilters = { ...EMPTY_PROFILE_FILTERS } as Partial<ProfileFilters>;
    delete legacyFilters.platformTag;
    const legacy = { ...view(), filters: legacyFilters };
    const decoded = decodeSavedProfileViews(JSON.stringify([legacy]));
    expect(decoded.invalid).toBe(false);
    expect(decoded.views[0]?.filters.platformTag).toBe('');

    const invalid = { ...view(), filters: { ...EMPTY_PROFILE_FILTERS, platformTag: 7 } };
    const rejected = decodeSavedProfileViews(JSON.stringify([invalid]));
    expect(rejected.views).toEqual([]);
    expect(rejected.invalid).toBe(true);
  });

  it('每页数量随视图保存，旧视图和异常值回退默认 25', () => {
    const pageSize50 = view({ pageSize: 50 });
    expect(decodeSavedProfileViews(JSON.stringify([pageSize50])).views[0]?.pageSize).toBe(50);

    const legacy = { ...view(), pageSize: undefined };
    expect(decodeSavedProfileViews(JSON.stringify([legacy])).views[0]?.pageSize).toBe(25);
    const invalid = { ...view(), pageSize: 20 };
    expect(decodeSavedProfileViews(JSON.stringify([invalid])).views[0]?.pageSize).toBe(25);
  });

  it('损坏 JSON、重复 ID/名称和异常字段不会让整个视图列表失效', () => {
    expect(decodeSavedProfileViews('{bad json')).toEqual({ views: [], invalid: true });
    const decoded = decodeSavedProfileViews(JSON.stringify([
      view(),
      view({ name: '另一个名称' }),
      view({ id: 'view-3', name: '美区 amazon 星标' }),
      { id: 'broken', name: '缺少筛选' },
    ]));
    expect(decoded.invalid).toBe(true);
    expect(decoded.views.map((item) => item.id)).toEqual(['view-1']);
  });

  it('本地存储不可用时明确返回降级状态', () => {
    vi.stubGlobal('window', {
      localStorage: { getItem: () => { throw new Error('blocked'); } },
    });
    expect(loadSavedProfileViews()).toEqual({ views: [], issue: 'unavailable' });

    vi.stubGlobal('window', {
      localStorage: { getItem: () => '{bad json' },
    });
    expect(loadSavedProfileViews()).toEqual({ views: [], issue: 'invalid' });
  });

  it('视图写入失败时返回 false，由页面保留当前会话状态', () => {
    vi.stubGlobal('window', {
      localStorage: { setItem: () => { throw new Error('quota exceeded'); } },
    });
    expect(persistSavedProfileViews([view()])).toBe(false);
  });
});
