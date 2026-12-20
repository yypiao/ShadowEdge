import type { FingerprintPortraitVersion, FingerprintProfile, Platform } from '@shadowedge/core';
import {
  FINGERPRINT_PORTRAIT_VERSION_V2,
  FINGERPRINT_PORTRAIT_VERSION_V3,
  SeededRandom,
  ShadowEdgeError,
} from '@shadowedge/core';
import {
  BUILTIN_CATALOG_VERSION,
  cloneFingerprintDatabase,
  registerFingerprintCatalog,
  resolveFingerprintCatalog,
} from './catalog-registry.js';
import { checkFingerprintConsistency } from './consistency.js';
import { LEGACY_CATALOG_VERSION, loadFingerprintCatalog } from './catalog-store.js';
import { alignHardwareToGpu } from './hardware-policy.js';

/* ------------------------------------------------------------------ */
/*  指纹画像生成器：基于 seed 确定性产出所有指纹维度。               */
/*  内部维护一份随时更新的真实浏览器指纹库作为素材池。               */
/* ------------------------------------------------------------------ */

export interface FingerprintDatabase {
  userAgents: Record<Platform, string[]>;
  uaDatas: Record<Platform, FingerprintProfile['userAgentData'][]>;
  screens: FingerprintProfile['screen'][];
  fonts: Record<Platform, string[]>;
  /** platforms 为「跟随宿主机」模式的平台约束标签；缺省表示全平台可用（保持旧行为）。 */
  webglVendors: Array<{ vendor: string; renderer: string; platforms?: Platform[] }>;
}

/** 嵌入式指纹素材库 —— 实际生产环境应定期从遥测集群拉取并编译。 */
const DEFAULT_DB: FingerprintDatabase = {
  userAgents: {
    windows: [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
    ],
    macos: [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ],
    linux: [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ],
  },
  uaDatas: {
    windows: [
      {
        brands: [
          { brand: 'Chromium', version: '131' },
          { brand: 'Google Chrome', version: '131' },
          { brand: 'Not?A_Brand', version: '99' },
        ],
        platform: 'Windows',
        platformVersion: '15.0.0',
        architecture: 'x86',
        bitness: '64',
        model: '',
        fullVersion: '131.0.6778.86',
        mobile: false,
      },
    ],
    macos: [
      {
        brands: [
          { brand: 'Chromium', version: '131' },
          { brand: 'Google Chrome', version: '131' },
          { brand: 'Not?A_Brand', version: '99' },
        ],
        platform: 'macOS',
        platformVersion: '14_6',
        architecture: 'x86',
        bitness: '64',
        model: '',
        fullVersion: '131.0.6778.86',
        mobile: false,
      },
    ],
    linux: [
      {
        brands: [
          { brand: 'Chromium', version: '131' },
          { brand: 'Google Chrome', version: '131' },
          { brand: 'Not?A_Brand', version: '99' },
        ],
        platform: 'Linux',
        platformVersion: '',
        architecture: 'x86',
        bitness: '64',
        model: '',
        fullVersion: '131.0.6778.86',
        mobile: false,
      },
    ],
  },
  screens: [
    {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelRatio: 1,
    },
    {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1030,
      colorDepth: 24,
      pixelRatio: 1,
    },
    { width: 1440, height: 900, availWidth: 1440, availHeight: 860, colorDepth: 24, pixelRatio: 2 },
    {
      width: 2560,
      height: 1440,
      availWidth: 2560,
      availHeight: 1400,
      colorDepth: 30,
      pixelRatio: 1,
    },
    { width: 1366, height: 768, availWidth: 1366, availHeight: 730, colorDepth: 24, pixelRatio: 1 },
  ],
  fonts: {
    windows: [
      'Arial',
      'Calibri',
      'Cambria',
      'Courier New',
      'Georgia',
      'Segoe UI',
      'Tahoma',
      'Times New Roman',
      'Verdana',
      'Webdings',
    ],
    macos: [
      'Helvetica',
      'Arial',
      'Georgia',
      'Times New Roman',
      'Courier',
      'Verdana',
      'Trebuchet MS',
      'Lucida Grande',
      'Menlo',
      'Monaco',
    ],
    linux: [
      'DejaVu Sans',
      'DejaVu Serif',
      'Liberation Sans',
      'Liberation Serif',
      'Ubuntu',
      'Noto Sans',
      'Noto Serif',
      'Droid Sans',
      'Cantarell',
      'FreeSans',
    ],
  },
  webglVendors: [
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      platforms: ['windows'],
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)',
      platforms: ['macos'],
    },
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      platforms: ['windows'],
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon Pro 5500M, OpenGL 4.1)',
      platforms: ['macos'],
    },
  ],
};

registerFingerprintCatalog(BUILTIN_CATALOG_VERSION, DEFAULT_DB);

/** 'host' → 宿主机平台。fingerprint 在 Node 主进程运行，process.platform 即宿主。 */
export function resolvePlatform(platform?: Platform | 'host'): Platform {
  if (platform && platform !== 'host') return platform;
  const nodePlatform = typeof process !== 'undefined' ? process.platform : 'win32';
  return nodePlatform === 'darwin' ? 'macos' : nodePlatform === 'win32' ? 'windows' : 'linux';
}

export interface FingerprintGeneratorOptions {
  seed: string;
  /** 传 'host' 跟随宿主机平台（推荐默认）；显式平台保持历史 pick 行为不变。 */
  platform?: Platform | 'host';
  overrides?: Partial<FingerprintProfile>;
  /** 选择不可变素材快照；缺省使用 131 历史快照。 */
  catalogVersion?: string;
  db?: Partial<FingerprintDatabase>;
  /** 审计旧 host 画像时重放同平台 GPU 过滤；新生成通常无需显式传入。 */
  enforcePlatformGpu?: boolean;
  /** 缺省沿用画像自身版本；历史 seed 的重放必须显式保持 v1。 */
  portraitVersion?: FingerprintPortraitVersion;
}

export interface FingerprintAuditOptions {
  /** 与生成时相同的素材覆盖；使用版本化 catalog 的环境必须一并传入。 */
  db?: Partial<FingerprintDatabase>;
  /** 与生成时相同的显式覆写（平台/GPU 等）。 */
  overrides?: Partial<FingerprintProfile>;
  /** 仅用于缺少 catalogVersion 的历史画像；正常审计以画像字段为准。 */
  catalogVersion?: string;
}

const PORTRAIT_V3_MAX_ATTEMPTS = 24;

/** Linux 没有历史 D3D11/Apple 素材；v3 在空候选池时使用平台真实的 Mesa OpenGL 组合。 */
const V3_LINUX_GPU: FingerprintDatabase['webglVendors'][number] = {
  vendor: 'Google Inc. (Intel)',
  renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)',
  platforms: ['linux'],
};

function dottedMacPlatformVersion(ua: string, current: string): string {
  const candidate = /^\d+(?:\.\d+){2,3}$/.test(current) ? current : undefined;
  if (candidate) return candidate;
  const match =
    current.match(/^(\d+)[._](\d+)(?:[._](\d+))?/) ??
    ua.match(/Mac OS X (\d+)[._](\d+)(?:[._](\d+))?/i);
  if (!match) return current;
  return `${match[1]}.${match[2]}.${match[3] ?? '0'}`;
}

/**
 * v2 只修正派生的 UA-CH 字段，不重抽 seed，因此 UA、屏幕、GPU、噪声等保持不变。
 * v3 在此基础上把已知 GPU 对应的 CPU/内存档位收敛到合理范围。
 * 显式迁移历史画像时调用；不能在读取旧画像时静默执行。
 */
export function migrateFingerprintPortrait(
  profile: FingerprintProfile,
  version:
    | typeof FINGERPRINT_PORTRAIT_VERSION_V2
    | typeof FINGERPRINT_PORTRAIT_VERSION_V3 = FINGERPRINT_PORTRAIT_VERSION_V2,
): FingerprintProfile {
  if (version !== FINGERPRINT_PORTRAIT_VERSION_V2 && version !== FINGERPRINT_PORTRAIT_VERSION_V3) {
    throw new ShadowEdgeError('E_FINGERPRINT_VERSION_UNSUPPORTED', '仅支持迁移到 v2/v3 画像规则');
  }
  const userAgentData = { ...profile.userAgentData };
  if (profile.platform === 'macos') {
    userAgentData.platformVersion = dottedMacPlatformVersion(
      profile.userAgent,
      userAgentData.platformVersion,
    );
    const gpu = `${profile.webgl.vendor} ${profile.webgl.renderer}`;
    if (/Apple|\bMetal\b/i.test(gpu)) userAgentData.architecture = 'arm';
    else if (/Intel|AMD|Radeon/i.test(gpu)) userAgentData.architecture = 'x86';
  }
  const hardware =
    version === FINGERPRINT_PORTRAIT_VERSION_V3
      ? alignHardwareToGpu(profile.hardware, profile.platform, profile.webgl)
      : profile.hardware;
  return { ...profile, portraitVersion: version, userAgentData, hardware };
}

/** 构造一份可注册的完整素材快照；注册后运行期不可修改。 */
export function createFingerprintDatabase(
  overrides?: Partial<FingerprintDatabase>,
): FingerprintDatabase {
  return cloneFingerprintDatabase(mergeDb(overrides));
}

export function generateFingerprint(options: FingerprintGeneratorOptions): FingerprintProfile {
  const portraitVersion = options.portraitVersion ?? options.overrides?.portraitVersion ?? 1;
  if (portraitVersion === FINGERPRINT_PORTRAIT_VERSION_V3) {
    return generateV3Fingerprint(options);
  }
  return generateCandidate(options, options.seed, portraitVersion);
}

function generateV3Fingerprint(options: FingerprintGeneratorOptions): FingerprintProfile {
  let lastIssues: string[] = [];
  for (let attempt = 0; attempt < PORTRAIT_V3_MAX_ATTEMPTS; attempt += 1) {
    // 派生 seed 只决定本次候选的随机序列；profile.seed 始终保留用户种子，审计才能重放。
    const rngSeed =
      attempt === 0 ? options.seed : `${options.seed}\u0000portrait-v3-attempt-${attempt}`;
    const candidate = generateCandidate(
      { ...options, overrides: undefined },
      rngSeed,
      FINGERPRINT_PORTRAIT_VERSION_V3,
    );
    const consistency = checkFingerprintConsistency(candidate);
    if (consistency.consistent) {
      const result = options.overrides ? applyOverrides(candidate, options.overrides) : candidate;
      result.catalogVersion = candidate.catalogVersion;
      result.seed = options.seed;
      // overrides 可以改其他字段，但不能把 v3 的派生规则降级。
      result.portraitVersion = FINGERPRINT_PORTRAIT_VERSION_V3;
      return result;
    }
    lastIssues = consistency.issues;
  }
  throw new ShadowEdgeError(
    'E_FINGERPRINT_INCONSISTENT',
    `v3 画像连续 ${PORTRAIT_V3_MAX_ATTEMPTS} 次未通过一致性检查，已停止生成：${lastIssues.join('；')}`,
    {
      details: {
        seed: options.seed,
        attempts: PORTRAIT_V3_MAX_ATTEMPTS,
        issues: lastIssues,
      },
    },
  );
}

function generateCandidate(
  options: FingerprintGeneratorOptions,
  rngSeed: string,
  portraitVersion: FingerprintPortraitVersion,
): FingerprintProfile {
  const { seed, overrides } = options;
  const catalogVersion = options.catalogVersion ?? (options.db ? 'custom' : LEGACY_CATALOG_VERSION);
  const registeredDb = options.catalogVersion
    ? resolveFingerprintCatalog(options.catalogVersion)
    : undefined;
  if (
    options.catalogVersion &&
    !options.db &&
    !registeredDb &&
    !/^\d+\.\d+\.\d+\.\d+$/.test(options.catalogVersion)
  ) {
    throw new ShadowEdgeError(
      'E_FINGERPRINT_CATALOG_NOT_FOUND',
      `指纹素材快照未注册: ${options.catalogVersion}`,
      { details: { catalogVersion: options.catalogVersion } },
    );
  }
  const versionedDb =
    options.catalogVersion && !options.db && !registeredDb
      ? loadFingerprintCatalog(options.catalogVersion).db
      : options.db;
  const followHost = options.platform === 'host';
  const platform = resolvePlatform(options.platform ?? 'windows');
  const rng = new SeededRandom(rngSeed);
  const replaceUaPools =
    options.catalogVersion !== undefined && options.catalogVersion !== 'custom';
  const db = mergeDb(versionedDb, replaceUaPools, registeredDb ?? DEFAULT_DB);

  const ua = rng.pick(db.userAgents[platform]);
  // Client Hints 必须由 UA 派生：UA 与 UA-CH 互相打脸是最常见的判定点
  // （Pixelscan 实测：UA 说 Edge 130、CH 说 Chrome 131 时直接判 inconsistent）
  const uaData = syncUserAgentData(ua, rng.pick(db.uaDatas[platform]));
  const screen = rng.pick(db.screens);
  // 跟随宿主机时 GPU 限定同系（Mac 不出 NVIDIA D3D11）；显式平台维持旧候选集防历史环境漂移
  const enforcePlatformGpu =
    portraitVersion === FINGERPRINT_PORTRAIT_VERSION_V3 ||
    (options.enforcePlatformGpu ??
      (followHost ||
        (options.catalogVersion !== undefined &&
          ![LEGACY_CATALOG_VERSION, 'custom'].includes(catalogVersion))));
  const compatibleWebgl = enforcePlatformGpu
    ? db.webglVendors.filter((g) => !g.platforms || g.platforms.includes(platform))
    : db.webglVendors;
  // 旧版本平台素材缺失时保持全量回退；v3 改用平台真实 GPU，避免把 D3D11/Apple 带到 Linux。
  const webglPool =
    compatibleWebgl.length > 0
      ? compatibleWebgl
      : portraitVersion === FINGERPRINT_PORTRAIT_VERSION_V3 && platform === 'linux'
        ? [V3_LINUX_GPU]
        : db.webglVendors;
  const webgl = rng.pick(webglPool);
  const fontPool = db.fonts[platform];

  const profile: FingerprintProfile = {
    catalogVersion,
    seed,
    platform,
    userAgent: ua,
    userAgentData: uaData,
    screen: { ...screen },
    viewport: { width: screen.width, height: screen.availHeight },
    languages: rng.pick([
      ['en-US', 'en'],
      ['zh-CN', 'zh'],
      ['en-GB', 'en'],
      ['ja-JP', 'ja'],
      ['ko-KR', 'ko'],
    ]),
    timezone: rng.pick([
      'America/New_York',
      'America/Chicago',
      'America/Los_Angeles',
      'Asia/Shanghai',
      'Asia/Tokyo',
      'Asia/Seoul',
      'Asia/Singapore',
      'Europe/London',
      'Europe/Berlin',
      'Europe/Paris',
      'Australia/Sydney',
      'America/Sao_Paulo',
    ]),
    hardware: {
      deviceMemoryGb: rng.pick([4, 8, 16, 32]),
      hardwareConcurrency: rng.pick([4, 6, 8, 12, 16]),
      maxTouchPoints: platform === 'macos' ? 0 : rng.pick([0, 1, 5, 10]),
    },
    webgl: { vendor: webgl.vendor, renderer: webgl.renderer, noise: 'noise' },
    canvas: 'noise',
    audio: 'noise',
    clientRects: 'noise',
    fonts: { mode: 'whitelist', families: rng.sample(fontPool, 8) },
    webrtc: { mode: 'replace' },
    media: { audioInputs: 1, videoInputs: 1, audioOutputs: 1 },
    disabledFeatures: [],
  };

  if (portraitVersion === FINGERPRINT_PORTRAIT_VERSION_V3) {
    profile.hardware = alignHardwareToGpu(profile.hardware, platform, profile.webgl);
  }

  const result = overrides ? applyOverrides(profile, overrides) : profile;
  // catalogVersion 由生成入口控制，不能被业务 overrides 偷换，否则审计会加载错误快照。
  result.catalogVersion = catalogVersion;
  if (portraitVersion === FINGERPRINT_PORTRAIT_VERSION_V2) {
    return migrateFingerprintPortrait(result, FINGERPRINT_PORTRAIT_VERSION_V2);
  }
  if (portraitVersion === FINGERPRINT_PORTRAIT_VERSION_V3) {
    return migrateFingerprintPortrait(result, FINGERPRINT_PORTRAIT_VERSION_V3);
  }
  return result;
}

/**
 * 由 UA 解析品牌与大版本，校正 UA-CH，保证两者同源。
 * 数据库里的 CH 素材保留完整版本号等细节，只替换可能冲突的品牌/主版本。
 */
export function syncUserAgentData(
  ua: string,
  base: FingerprintProfile['userAgentData'],
): FingerprintProfile['userAgentData'] {
  const edge = ua.match(/Edg\/(\d+)[\d.]*/);
  const chrome = ua.match(/Chrome\/(\d+)[\d.]*/);
  const major = edge?.[1] ?? chrome?.[1];
  if (!major) return base;

  const brands: FingerprintProfile['userAgentData']['brands'] = [
    { brand: 'Chromium', version: major },
    edge ? { brand: 'Microsoft Edge', version: major } : { brand: 'Google Chrome', version: major },
    { brand: 'Not?A_Brand', version: '99' },
  ];
  return {
    ...base,
    brands,
    fullVersion: base.fullVersion.replace(/^\d+/, major),
  };
}

function mergeDb(
  overrides?: Partial<FingerprintDatabase>,
  replaceUaPools = false,
  base: FingerprintDatabase = DEFAULT_DB,
): FingerprintDatabase {
  if (!overrides) return base;
  const merged: FingerprintDatabase = {
    userAgents: { ...base.userAgents },
    uaDatas: { ...base.uaDatas },
    screens: [...base.screens],
    fonts: { ...base.fonts },
    webglVendors: [...base.webglVendors],
  };
  if (overrides.userAgents) {
    for (const key of Object.keys(overrides.userAgents) as Platform[]) {
      merged.userAgents[key] = replaceUaPools
        ? [...overrides.userAgents[key]!]
        : [...(merged.userAgents[key] ?? []), ...overrides.userAgents[key]!];
    }
  }
  if (overrides.uaDatas) {
    for (const key of Object.keys(overrides.uaDatas) as Platform[]) {
      merged.uaDatas[key] = replaceUaPools
        ? [...overrides.uaDatas[key]!]
        : [...(merged.uaDatas[key] ?? []), ...overrides.uaDatas[key]!];
    }
  }
  if (overrides.screens) merged.screens = [...merged.screens, ...overrides.screens];
  if (overrides.fonts) {
    for (const key of Object.keys(overrides.fonts) as Platform[]) {
      merged.fonts[key] = [...(merged.fonts[key] ?? []), ...overrides.fonts[key]!];
    }
  }
  if (overrides.webglVendors) {
    merged.webglVendors = [...merged.webglVendors, ...overrides.webglVendors];
  }
  return merged;
}

/**
 * 应用用户覆写。对象型字段做一层合并（例如只想改 screen.width 而保留其余字段），
 * 标量与数组直接替换。
 */
function applyOverrides(
  base: FingerprintProfile,
  overrides: Partial<FingerprintProfile>,
): FingerprintProfile {
  const result: FingerprintProfile = { ...base };
  for (const key of Object.keys(overrides) as Array<keyof FingerprintProfile>) {
    const value = overrides[key];
    if (value === undefined) continue;
    const current = result[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      Object.assign(result, { [key]: { ...current, ...value } });
    } else {
      Object.assign(result, { [key]: value });
    }
  }
  return result;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 一致性审计：检查指定种子是否可复现已有指纹。 */
export function auditFingerprint(
  current: FingerprintProfile,
  options: FingerprintAuditOptions = {},
): {
  consistent: boolean;
  issues: string[];
  warnings?: string[];
} {
  const issues: string[] = [];
  const portraitVersion: FingerprintPortraitVersion = current.portraitVersion ?? 1;
  const catalogVersion = options.catalogVersion ?? current.catalogVersion ?? LEGACY_CATALOG_VERSION;
  const catalogDb = resolveFingerprintCatalog(catalogVersion);
  const regenerated: FingerprintProfile[] = [];
  if (catalogDb || /^\d+\.\d+\.\d+\.\d+$/.test(catalogVersion)) {
    const regenerateOptions = {
      seed: current.seed,
      platform: current.platform,
      db: options.db,
      catalogVersion,
      overrides: options.overrides,
      portraitVersion,
    };
    // host 生成与显式平台生成在历史版本中使用不同 GPU 候选池。两种都按画像内
    // 固定平台重放，不读取当前审计机器，兼顾跨机器确定性与旧 host 环境兼容。
    regenerated.push(
      generateFingerprint(regenerateOptions),
      generateFingerprint({ ...regenerateOptions, enforcePlatformGpu: true }),
    );
    if (!regenerated.some((fp) => fp.userAgent === current.userAgent)) {
      issues.push('userAgent 与 seed 不匹配');
    }
    if (!regenerated.some((fp) => fp.screen.width === current.screen.width)) {
      issues.push('屏幕宽度与 seed 不匹配');
    }
    if (!regenerated.some((fp) => fp.webgl.vendor === current.webgl.vendor)) {
      issues.push('WebGL vendor 与 seed 不匹配');
    }
    if (
      portraitVersion >= FINGERPRINT_PORTRAIT_VERSION_V2 &&
      !regenerated.some(
        (fp) =>
          fp.userAgentData.architecture === current.userAgentData.architecture &&
          fp.userAgentData.platformVersion === current.userAgentData.platformVersion,
      )
    ) {
      issues.push('userAgentData 架构或平台版本与 v2 画像派生规则不匹配');
    }
  } else {
    issues.push(`catalogVersion（${catalogVersion}）未注册，无法按历史素材复现`);
  }

  const syncedUaData = syncUserAgentData(current.userAgent, current.userAgentData);
  if (JSON.stringify(syncedUaData) !== JSON.stringify(current.userAgentData)) {
    issues.push('userAgentData 品牌/版本与 userAgent 不一致');
  }
  const crossCheck = checkFingerprintConsistency(current, {
    allowedFonts:
      options.db?.fonts?.[current.platform] ??
      catalogDb?.fonts[current.platform] ??
      DEFAULT_DB.fonts[current.platform],
  });
  issues.push(...crossCheck.issues);
  return {
    consistent: issues.length === 0,
    issues,
    ...(crossCheck.warnings?.length ? { warnings: crossCheck.warnings } : {}),
  };
}

export { buildInjectionScript } from './inject.js';
export type { InjectionOptions } from './inject.js';
export { buildClientHintHeaders } from './client-hints.js';
export { FINGERPRINT_PORTRAIT_VERSION_V2, FINGERPRINT_PORTRAIT_VERSION_V3 } from '@shadowedge/core';
export {
  checkFingerprintConsistency,
  detectUserAgentPlatform,
  detectUserAgentVersion,
} from './consistency.js';
export type { ConsistencyOptions, ConsistencyResult } from './consistency.js';
export {
  buildChromeCatalog,
  catalogPlatforms,
  catalogToGeneratorDb,
  parseChromeStableVersion,
  parseFingerprintCatalog,
} from './catalog.js';
export type {
  CatalogGeneratorDb,
  ChromeCatalogMeta,
  FingerprintCatalog,
  FingerprintCatalogEntry,
} from './catalog.js';
export {
  CURRENT_CATALOG_VERSION,
  LEGACY_CATALOG_VERSION,
  loadFingerprintCatalog,
} from './catalog-store.js';
export {
  BUILTIN_CATALOG_VERSION,
  listFingerprintCatalogVersions,
  registerFingerprintCatalog,
  resolveFingerprintCatalog,
} from './catalog-registry.js';
export { deriveGeoOverrides } from './geo-follow.js';
export type { GeoInput } from './geo-follow.js';
export {
  findGeolocationTimezoneIssue,
  geoDistanceKm,
  MAX_PROXY_GEO_DISTANCE_KM,
} from './geo-consistency.js';
