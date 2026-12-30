import type { LocalBridgeShellKind } from './local-bridge.js';

/**
 * 品牌与对外展示名称唯一事实来源。
 * 后续若需更名或做 OEM 定制，仅需调整此配置（或通过环境变量覆写），
 * 即可同步更新 Web 控制台、提示文案、扩展清单、断网页与本地主控浏览器品牌标识。
 * 对外文案一律使用品牌内核名，不暴露底层浏览器引擎字样。
 */
export interface BrandConfig {
  /** 中文品牌名 */
  readonly nameZh: string;
  /** 英文品牌名 */
  readonly nameEn: string;
  /** 双语完整展示名 */
  readonly displayName: string;
  /** 大写徽标词 */
  readonly wordmark: string;
  /** 极简缩写（图片加载前兜底） */
  readonly shortMark: string;
  /** 控制台副标题 */
  readonly consoleSubtitle: string;
  /** 品牌标语（英文副标） */
  readonly taglineEn: string;
  /** 对外展示的自研安全内核名称（不含底层引擎名） */
  readonly kernelNameZh: string;
  readonly kernelNameEn: string;
  /** 本地执行引擎展示名 */
  readonly engineNameZh: string;
  /** 主控浏览器应用展示名 */
  readonly browserNameZh: string;
  readonly browserNameEn: string;
  /** 安全助手插件展示名 */
  readonly helperNameZh: string;
}

export const DEFAULT_BRAND: BrandConfig = {
  nameZh: '铜葫芦',
  nameEn: 'Tonghulu',
  displayName: '铜葫芦 Tonghulu',
  wordmark: 'TONGHULU',
  shortMark: 'THL',
  consoleSubtitle: '云端隔离设备指挥台',
  taglineEn: 'STEALTH CORE · ZERO-EXPOSURE CLOUD DECK',
  kernelNameZh: '铜葫芦安全内核',
  kernelNameEn: 'Tonghulu Core',
  engineNameZh: '铜葫芦本地引擎',
  browserNameZh: '铜葫芦安全浏览器',
  browserNameEn: 'Tonghulu Browser',
  helperNameZh: '铜葫芦安全助手',
};

export function createBrandConfig(overrides?: Partial<BrandConfig>): BrandConfig {
  if (!overrides) return DEFAULT_BRAND;
  const pick = <K extends keyof BrandConfig>(key: K): string => {
    const val = overrides[key];
    return typeof val === 'string' && val.trim() ? val.trim() : DEFAULT_BRAND[key];
  };
  const nameZh = pick('nameZh');
  const nameEn = pick('nameEn');
  return {
    nameZh,
    nameEn,
    displayName:
      typeof overrides.displayName === 'string' && overrides.displayName.trim()
        ? overrides.displayName.trim()
        : `${nameZh} ${nameEn}`,
    wordmark:
      typeof overrides.wordmark === 'string' && overrides.wordmark.trim()
        ? overrides.wordmark.trim()
        : nameEn.toUpperCase(),
    shortMark: pick('shortMark'),
    consoleSubtitle: pick('consoleSubtitle'),
    taglineEn: pick('taglineEn'),
    kernelNameZh: pick('kernelNameZh'),
    kernelNameEn: pick('kernelNameEn'),
    engineNameZh: pick('engineNameZh'),
    browserNameZh: pick('browserNameZh'),
    browserNameEn: pick('browserNameEn'),
    helperNameZh: pick('helperNameZh'),
  };
}

/** 将内部壳类型格式化为对外品牌名称，不暴露底层技术代号。 */
export function formatShellKindLabel(
  shellKind: LocalBridgeShellKind | undefined,
  brand: BrandConfig = DEFAULT_BRAND,
): string {
  if (shellKind === 'chromium-daemon') return `${brand.engineNameZh} · 独立守护`;
  if (shellKind === 'electron-thin') return `${brand.engineNameZh} · 桌面端`;
  return '纯网页云端模式';
}

/** 将内核版本格式化为品牌化内核标签，绝不暴露底层 Chromium 字样。 */
export function formatKernelVersionLabel(
  kernelVersion: string | undefined,
  brand: BrandConfig = DEFAULT_BRAND,
): string {
  return kernelVersion ? `${brand.kernelNameZh} v${kernelVersion}` : brand.kernelNameZh;
}
