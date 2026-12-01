import type { FingerprintProfile, Platform } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import type { FingerprintDatabase } from './index.js';

/** 当前内置素材池的不可变版本号。修改 DEFAULT_DB 时必须新增版本并保留旧快照。 */
export const BUILTIN_CATALOG_VERSION = 'builtin-2026-10-22';

const catalogs = new Map<string, FingerprintDatabase>();
const PLATFORMS: readonly Platform[] = ['windows', 'macos', 'linux'];

function cloneUserAgentData(
  value: FingerprintProfile['userAgentData'],
): FingerprintProfile['userAgentData'] {
  return {
    brands: value.brands.map(({ brand, version }) => ({ brand, version })),
    platform: value.platform,
    platformVersion: value.platformVersion,
    architecture: value.architecture,
    bitness: value.bitness,
    model: value.model,
    fullVersion: value.fullVersion,
    mobile: value.mobile,
  };
}

function cloneArrays<T>(value: Record<Platform, T[]>, copy: (item: T) => T): Record<Platform, T[]> {
  return {
    windows: value.windows.map(copy),
    macos: value.macos.map(copy),
    linux: value.linux.map(copy),
  };
}

export function cloneFingerprintDatabase(db: FingerprintDatabase): FingerprintDatabase {
  return {
    userAgents: cloneArrays(db.userAgents, (userAgent) => userAgent),
    uaDatas: cloneArrays(db.uaDatas, cloneUserAgentData),
    screens: db.screens.map((screen) => ({ ...screen })),
    fonts: cloneArrays(db.fonts, (family) => family),
    webglVendors: db.webglVendors.map((gpu) => ({
      vendor: gpu.vendor,
      renderer: gpu.renderer,
      ...(gpu.platforms ? { platforms: [...gpu.platforms] } : {}),
    })),
  };
}

function freezeFingerprintDatabase(db: FingerprintDatabase): FingerprintDatabase {
  for (const platform of PLATFORMS) {
    Object.freeze(db.userAgents[platform]);
    Object.freeze(db.uaDatas[platform]);
    for (const uaData of db.uaDatas[platform]) {
      Object.freeze(uaData.brands);
      Object.freeze(uaData);
    }
    Object.freeze(db.fonts[platform]);
  }
  db.screens.forEach((screen) => Object.freeze(screen));
  db.webglVendors.forEach((gpu) => {
    if (gpu.platforms) Object.freeze(gpu.platforms);
    Object.freeze(gpu);
  });
  Object.freeze(db.userAgents);
  Object.freeze(db.uaDatas);
  Object.freeze(db.screens);
  Object.freeze(db.fonts);
  Object.freeze(db.webglVendors);
  return Object.freeze(db);
}

/** 注册一份不可变素材快照。同一版本只能注册一次，避免历史环境在运行中漂移。 */
export function registerFingerprintCatalog(version: string, db: FingerprintDatabase): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) {
    throw new ShadowEdgeError('E_INTERNAL', `非法 catalog 版本号: ${version}`);
  }
  if (catalogs.has(version)) {
    throw new ShadowEdgeError('E_INTERNAL', `catalog 版本已注册且不可覆盖: ${version}`);
  }
  catalogs.set(version, freezeFingerprintDatabase(cloneFingerprintDatabase(db)));
}

export function resolveFingerprintCatalog(version: string): FingerprintDatabase | undefined {
  return catalogs.get(version);
}

export function listFingerprintCatalogVersions(): string[] {
  return [...catalogs.keys()];
}
