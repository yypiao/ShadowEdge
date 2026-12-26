import { existsSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { BrowserStorageState, ProfileClearCacheScope } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';

const HTTP_CACHE_PATHS = [
  'Default/Cache',
  'Default/Code Cache',
  'Default/GPUCache',
  'Default/Media Cache',
  'ShaderCache',
  'GrShaderCache',
  'GraphiteDawnCache',
] as const;

const SITE_DATA_CACHE_PATHS = [
  'Default/Service Worker',
  'Default/Session Storage',
  'Default/Local Storage',
  'Default/IndexedDB',
  'Default/File System',
  'Default/Storage',
] as const;

const LOCAL_COOKIE_FILES = [
  'Default/Cookies',
  'Default/Cookies-journal',
  'Default/Network/Cookies',
  'Default/Network/Cookies-journal',
] as const;

function resolveContainedPath(rootDir: string, relativePath: string): string {
  const root = resolve(rootDir);
  const target = resolve(root, relativePath);
  if (!target.startsWith(root + sep)) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '清理路径越界，已拒绝执行');
  }
  return target;
}

/** 仅清理受托管环境目录下的指定缓存子目录，保留 Cookie、书签与扩展配置。 */
export function clearProfileCacheDirectories(
  userDataDir: string,
  scope: ProfileClearCacheScope,
): number {
  const targets: readonly string[] =
    scope === 'http'
      ? HTTP_CACHE_PATHS
      : scope === 'site-data'
        ? SITE_DATA_CACHE_PATHS
        : [...HTTP_CACHE_PATHS, ...SITE_DATA_CACHE_PATHS];

  let clearedEntries = 0;
  for (const rel of targets) {
    const fullPath = resolveContainedPath(userDataDir, rel);
    if (!existsSync(fullPath)) continue;
    rmSync(fullPath, { recursive: true, force: true });
    clearedEntries += 1;
  }
  return clearedEntries;
}

/** 清理空闲环境本地 Chromium Cookie 数据库文件，防止旧文件在下次启动时回灌。 */
export function clearProfileLocalCookieFiles(userDataDir: string): number {
  let removed = 0;
  for (const rel of LOCAL_COOKIE_FILES) {
    const fullPath = resolveContainedPath(userDataDir, rel);
    if (!existsSync(fullPath)) continue;
    rmSync(fullPath, { force: true });
    removed += 1;
  }
  return removed;
}

export function serializeProfileCookies(cookies: BrowserStorageState['cookies']): string {
  return JSON.stringify(cookies, null, 2);
}

export function resolveCloneName(sourceName: string, index: number, total: number, customName?: string): string {
  const trimmedCustom = customName?.trim();
  if (total === 1) {
    return trimmedCustom && trimmedCustom.length > 0 ? trimmedCustom : `${sourceName}-副本`;
  }
  const base = trimmedCustom && trimmedCustom.length > 0 ? trimmedCustom : `${sourceName}-副本`;
  return `${base}-${String(index + 1).padStart(2, '0')}`;
}

export function buildEmptyCookieState(existing?: BrowserStorageState): BrowserStorageState {
  return {
    cookies: [],
    origins: existing?.origins ?? [],
    ...(existing?.sessionStorage ? { sessionStorage: existing.sessionStorage } : {}),
    ...(existing?.openTabs ? { openTabs: existing.openTabs } : {}),
    ...(existing?.history ? { history: existing.history } : {}),
  };
}

export function replaceStorageCookies(
  existing: BrowserStorageState | undefined,
  cookies: BrowserStorageState['cookies'],
): BrowserStorageState {
  return {
    cookies,
    origins: existing?.origins ?? [],
    ...(existing?.sessionStorage ? { sessionStorage: existing.sessionStorage } : {}),
    ...(existing?.openTabs ? { openTabs: existing.openTabs } : {}),
    ...(existing?.history ? { history: existing.history } : {}),
  };
}

export function assertManagedProfileDir(profilesDir: string, userDataDir: string, profileId: string): string {
  const expected = resolve(join(profilesDir, profileId));
  const actual = resolve(userDataDir);
  if (actual !== expected) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '拒绝清理非托管环境数据目录');
  }
  return actual;
}
