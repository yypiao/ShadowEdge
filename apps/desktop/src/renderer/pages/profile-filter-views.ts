import { parseProfileSortMode, type ProfileSortMode } from './profile-view-preferences.js';
import { DEFAULT_PROFILE_PAGE_SIZE, PROFILE_PAGE_SIZES, type ProfilePageSize } from './profile-pagination.js';
import {
  defaultProfileColumns,
  hasNonDefaultProfileColumns,
  parseProfileColumns,
  sameProfileColumns,
  type ProfileColumnPreferences,
} from './profile-table-preferences.js';

export const PROFILE_SAVED_VIEWS_KEY = 'shadowedge:profile-saved-views';
export const MAX_SAVED_PROFILE_VIEWS = 20;
export const MAX_PROFILE_VIEW_NAME_LENGTH = 30;

export interface ProfileFilters {
  keyword: string;
  groupId: string;
  tag: string;
  /** '' 表示全部平台，null 表示未设置平台，其余为归一化平台标识。 */
  platformTag: string | null;
  favoritesOnly: boolean;
  recentOnly: boolean;
}

export interface SavedProfileView {
  id: string;
  name: string;
  filters: ProfileFilters;
  sortMode: ProfileSortMode;
  columns: ProfileColumnPreferences;
  pageSize: ProfilePageSize;
}

export type SavedViewsStorageIssue = 'unavailable' | 'invalid' | null;

export interface SavedViewsLoadResult {
  views: SavedProfileView[];
  issue: SavedViewsStorageIssue;
}

export const EMPTY_PROFILE_FILTERS: ProfileFilters = {
  keyword: '',
  groupId: '',
  tag: '',
  platformTag: '',
  favoritesOnly: false,
  recentOnly: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length > maxLength) return undefined;
  return value;
}

function parseFilters(value: unknown): ProfileFilters | null {
  if (!isRecord(value)) return null;
  const keyword = boundedString(value.keyword, 200);
  const groupId = boundedString(value.groupId, 120);
  const tag = boundedString(value.tag, 64);
  if (keyword === undefined || groupId === undefined || tag === undefined) return null;
  if (value.favoritesOnly !== undefined && typeof value.favoritesOnly !== 'boolean') return null;
  if (value.recentOnly !== undefined && typeof value.recentOnly !== 'boolean') return null;
  let platformTag: string | null = '';
  if (value.platformTag === null) {
    platformTag = null;
  } else if (value.platformTag !== undefined) {
    const parsedPlatform = boundedString(value.platformTag, 64);
    if (parsedPlatform === undefined) return null;
    platformTag = parsedPlatform.trim().toLocaleLowerCase();
  }
  return {
    keyword, groupId, tag, platformTag,
    favoritesOnly: value.favoritesOnly === true,
    recentOnly: value.recentOnly === true,
  };
}

function parseView(value: unknown): SavedProfileView | null {
  if (!isRecord(value)) return null;
  const id = boundedString(value.id, 80);
  const rawName = boundedString(value.name, MAX_PROFILE_VIEW_NAME_LENGTH * 4);
  if (!id || !rawName) return null;
  const name = rawName.trim();
  if (!name || Array.from(name).length > MAX_PROFILE_VIEW_NAME_LENGTH || /\p{Cc}/u.test(name)) return null;
  const filters = parseFilters(value.filters);
  if (!filters) return null;
  const columns = parseProfileColumns(value.columns);
  if (!columns) return null;
  if (value.sortMode !== undefined && value.sortMode !== null && typeof value.sortMode !== 'string') return null;
  const pageSize = PROFILE_PAGE_SIZES.find((size) => size === value.pageSize) ?? DEFAULT_PROFILE_PAGE_SIZE;
  return {
    id,
    name,
    filters,
    sortMode: parseProfileSortMode(typeof value.sortMode === 'string' ? value.sortMode : null),
    columns,
    pageSize,
  };
}

export function decodeSavedProfileViews(raw: string): { views: SavedProfileView[]; invalid: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { views: [], invalid: true };
  }
  if (!Array.isArray(parsed)) return { views: [], invalid: true };

  const views: SavedProfileView[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  let invalid = parsed.length > MAX_SAVED_PROFILE_VIEWS;
  for (const candidate of parsed.slice(0, MAX_SAVED_PROFILE_VIEWS)) {
    const view = parseView(candidate);
    const nameKey = view?.name.toLocaleLowerCase();
    if (!view || ids.has(view.id) || !nameKey || names.has(nameKey)) {
      invalid = true;
      continue;
    }
    ids.add(view.id);
    names.add(nameKey);
    views.push(view);
  }
  return { views, invalid };
}

export function loadSavedProfileViews(): SavedViewsLoadResult {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(PROFILE_SAVED_VIEWS_KEY);
  } catch {
    return { views: [], issue: 'unavailable' };
  }
  if (raw === null) return { views: [], issue: null };
  const decoded = decodeSavedProfileViews(raw);
  return { views: decoded.views, issue: decoded.invalid ? 'invalid' : null };
}

export function persistSavedProfileViews(views: SavedProfileView[]): boolean {
  try {
    window.localStorage.setItem(PROFILE_SAVED_VIEWS_KEY, JSON.stringify(views));
    return true;
  } catch {
    return false;
  }
}

export function hasProfileFilters(filters: ProfileFilters): boolean {
  return Boolean(filters.keyword.trim() || filters.groupId || filters.tag ||
    filters.platformTag !== '' || filters.favoritesOnly || filters.recentOnly);
}

export function hasSavableProfileView(
  filters: ProfileFilters,
  sortMode: ProfileSortMode,
  columns: ProfileColumnPreferences = defaultProfileColumns(),
  pageSize: ProfilePageSize = DEFAULT_PROFILE_PAGE_SIZE,
): boolean {
  return hasProfileFilters(filters) || sortMode !== 'manual' ||
    hasNonDefaultProfileColumns(columns) || pageSize !== DEFAULT_PROFILE_PAGE_SIZE;
}

export function sameProfileFilters(left: ProfileFilters, right: ProfileFilters): boolean {
  return left.keyword === right.keyword && left.groupId === right.groupId &&
    left.tag === right.tag && left.platformTag === right.platformTag &&
    left.favoritesOnly === right.favoritesOnly &&
    left.recentOnly === right.recentOnly;
}

export function matchesSavedProfileView(
  view: SavedProfileView,
  filters: ProfileFilters,
  sortMode: ProfileSortMode,
  columns: ProfileColumnPreferences = defaultProfileColumns(),
  pageSize: ProfilePageSize = DEFAULT_PROFILE_PAGE_SIZE,
): boolean {
  return view.sortMode === sortMode && sameProfileFilters(view.filters, filters) &&
    sameProfileColumns(view.columns, columns) && view.pageSize === pageSize;
}

export function validateProfileViewName(
  rawName: string,
  views: SavedProfileView[],
  excludeId?: string,
): string | null {
  const name = rawName.trim();
  const length = Array.from(name).length;
  if (length < 1 || length > MAX_PROFILE_VIEW_NAME_LENGTH || /\p{Cc}/u.test(name)) {
    return `视图名称需为 1–${MAX_PROFILE_VIEW_NAME_LENGTH} 个可见字符`;
  }
  const duplicate = views.some((view) => view.id !== excludeId &&
    view.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  return duplicate ? '已有同名视图，请换一个名称' : null;
}
