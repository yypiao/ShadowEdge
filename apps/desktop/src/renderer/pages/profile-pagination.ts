export const PROFILE_PAGE_SIZE_STORAGE_KEY = 'shadowedge:profile-page-size';
export const PROFILE_PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_PROFILE_PAGE_SIZE = 25;

export type ProfilePageSize = (typeof PROFILE_PAGE_SIZES)[number];
export type ProfilePageItem = number | 'ellipsis-left' | 'ellipsis-right';

export interface ProfilePageSlice<T> {
  items: T[];
  page: number;
  pageCount: number;
  start: number;
  end: number;
  total: number;
}

export function parseProfilePageSize(value: string | null | undefined): ProfilePageSize {
  if (value === '10') return 10;
  if (value === '50') return 50;
  if (value === '100') return 100;
  return DEFAULT_PROFILE_PAGE_SIZE;
}

export function initialProfilePageSize(): ProfilePageSize {
  try {
    return parseProfilePageSize(window.localStorage.getItem(PROFILE_PAGE_SIZE_STORAGE_KEY));
  } catch {
    return DEFAULT_PROFILE_PAGE_SIZE;
  }
}

export function persistProfilePageSize(pageSize: ProfilePageSize): boolean {
  try {
    window.localStorage.setItem(PROFILE_PAGE_SIZE_STORAGE_KEY, String(pageSize));
    return true;
  } catch {
    return false;
  }
}

export function clampProfilePage(page: number, total: number, pageSize: number): number {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(1, Math.trunc(page)), pageCount);
}

export function paginateProfiles<T>(
  profiles: T[],
  requestedPage: number,
  pageSize: number,
): ProfilePageSlice<T> {
  const total = profiles.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = clampProfilePage(requestedPage, total, pageSize);
  const start = (page - 1) * pageSize;
  return {
    items: profiles.slice(start, start + pageSize),
    page,
    pageCount,
    start,
    end: Math.min(start + pageSize, total),
    total,
  };
}

/** 首尾页始终保留，当前页前后各显示一页，长列表用省略号折叠。 */
export function profilePageItems(currentPage: number, pageCount: number): ProfilePageItem[] {
  const pages = new Set<number>([1, pageCount]);
  for (let page = currentPage - 1; page <= currentPage + 1; page += 1) {
    if (page >= 1 && page <= pageCount) pages.add(page);
  }
  const ordered = [...pages].sort((left, right) => left - right);
  const items: ProfilePageItem[] = [];
  let previous = 0;
  for (const page of ordered) {
    if (previous > 0 && page - previous > 1) {
      items.push(page < currentPage ? 'ellipsis-left' : 'ellipsis-right');
    }
    items.push(page);
    previous = page;
  }
  return items;
}
