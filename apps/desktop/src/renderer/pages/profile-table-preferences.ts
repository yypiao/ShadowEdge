export const PROFILE_COLUMNS_STORAGE_KEY = 'shadowedge:profile-table-columns';

export const PROFILE_OPTIONAL_COLUMNS = ['platform', 'route', 'status', 'lastUsed'] as const;

export type ProfileOptionalColumn = (typeof PROFILE_OPTIONAL_COLUMNS)[number];
export type ProfileColumnPreferences = Record<ProfileOptionalColumn, boolean>;

export const PROFILE_COLUMN_LABELS: Record<ProfileOptionalColumn, string> = {
  platform: '平台 / 分组',
  route: '线路',
  status: '状态',
  lastUsed: '最近使用',
};

export const DEFAULT_PROFILE_COLUMNS: ProfileColumnPreferences = {
  platform: true,
  route: true,
  status: true,
  lastUsed: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function defaultProfileColumns(): ProfileColumnPreferences {
  return { ...DEFAULT_PROFILE_COLUMNS };
}

/** 旧视图没有 columns 字段时使用完整列；已存在的字段必须是布尔值。 */
export function parseProfileColumns(value: unknown): ProfileColumnPreferences | null {
  if (value === undefined) return defaultProfileColumns();
  if (!isRecord(value)) return null;
  const columns = defaultProfileColumns();
  for (const column of PROFILE_OPTIONAL_COLUMNS) {
    const candidate = value[column];
    if (candidate === undefined) continue;
    if (typeof candidate !== 'boolean') return null;
    columns[column] = candidate;
  }
  return columns;
}

export function decodeProfileColumns(raw: string | null): ProfileColumnPreferences {
  if (raw === null) return defaultProfileColumns();
  try {
    return parseProfileColumns(JSON.parse(raw)) ?? defaultProfileColumns();
  } catch {
    return defaultProfileColumns();
  }
}

export function initialProfileColumns(): ProfileColumnPreferences {
  try {
    return decodeProfileColumns(window.localStorage.getItem(PROFILE_COLUMNS_STORAGE_KEY));
  } catch {
    return defaultProfileColumns();
  }
}

export function persistProfileColumns(columns: ProfileColumnPreferences): boolean {
  try {
    window.localStorage.setItem(PROFILE_COLUMNS_STORAGE_KEY, JSON.stringify(columns));
    return true;
  } catch {
    return false;
  }
}

export function sameProfileColumns(
  left: ProfileColumnPreferences,
  right: ProfileColumnPreferences,
): boolean {
  return PROFILE_OPTIONAL_COLUMNS.every((column) => left[column] === right[column]);
}

export function hasNonDefaultProfileColumns(columns: ProfileColumnPreferences): boolean {
  return !sameProfileColumns(columns, DEFAULT_PROFILE_COLUMNS);
}
