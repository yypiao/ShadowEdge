import { ShadowEdgeError } from './errors.js';

/** 初版确定性 JS 注入算法。缺少该字段的历史环境也固定归入此版本。 */
export const FINGERPRINT_INJECTION_VERSION_V1 = 'v1' as const;
export const CURRENT_FINGERPRINT_INJECTION_VERSION = FINGERPRINT_INJECTION_VERSION_V1;

export type FingerprintInjectionVersion = typeof FINGERPRINT_INJECTION_VERSION_V1;

/**
 * 注入算法属于环境的持久化契约。未知版本必须停止启动，不能拿当前算法碰运气。
 * 未来新增算法时，应扩展此联合类型并提供显式迁移，而不是改变 v1 的实现。
 */
export function resolveFingerprintInjectionVersion(
  version: string | undefined,
): FingerprintInjectionVersion {
  if (version === undefined || version === FINGERPRINT_INJECTION_VERSION_V1) {
    return FINGERPRINT_INJECTION_VERSION_V1;
  }
  throw new ShadowEdgeError(
    'E_FINGERPRINT_VERSION_UNSUPPORTED',
    `环境使用的指纹注入算法 ${version} 不受当前版本支持，请先执行显式迁移`,
    { details: { injectionVersion: version } },
  );
}

/**
 * 画像生成规则版本。缺省归入 v1，保证历史 seed 的完整画像不会因应用升级而漂移。
 * v2 在不改变随机抽取顺序的前提下，修正 UA-CH 与 GPU 的常见整机组合。
 * v3 在 v2 基础上收敛已知 GPU 的 CPU/内存范围，并对候选画像做确定性一致性复检。
 */
export const FINGERPRINT_PORTRAIT_VERSION_V1 = 1 as const;
export const FINGERPRINT_PORTRAIT_VERSION_V2 = 2 as const;
export const FINGERPRINT_PORTRAIT_VERSION_V3 = 3 as const;
export const CURRENT_FINGERPRINT_PORTRAIT_VERSION = FINGERPRINT_PORTRAIT_VERSION_V3;

export type FingerprintPortraitVersion =
  | typeof FINGERPRINT_PORTRAIT_VERSION_V1
  | typeof FINGERPRINT_PORTRAIT_VERSION_V2
  | typeof FINGERPRINT_PORTRAIT_VERSION_V3;
