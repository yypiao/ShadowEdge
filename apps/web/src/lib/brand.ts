import {
  createBrandConfig,
  formatKernelVersionLabel,
  formatShellKindLabel,
  type BrandConfig,
} from '@shadowedge/core/brand';
import type { LocalBridgeShellKind } from '@shadowedge/core/local-bridge';

function readEnv(key: string): string | undefined {
  const val = (import.meta.env as Record<string, unknown>)[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

/**
 * Web 控制台运行时品牌配置。
 * 默认继承 @shadowedge/core/brand，并支持部署期通过 VITE_BRAND_* 环境变量一键换牌。
 */
export const BRAND: BrandConfig = createBrandConfig({
  nameZh: readEnv('VITE_BRAND_NAME_ZH'),
  nameEn: readEnv('VITE_BRAND_NAME_EN'),
  displayName: readEnv('VITE_BRAND_DISPLAY_NAME'),
  wordmark: readEnv('VITE_BRAND_WORDMARK'),
  shortMark: readEnv('VITE_BRAND_SHORT_MARK'),
  consoleSubtitle: readEnv('VITE_BRAND_SUBTITLE'),
  taglineEn: readEnv('VITE_BRAND_TAGLINE_EN'),
  kernelNameZh: readEnv('VITE_BRAND_KERNEL_ZH'),
  kernelNameEn: readEnv('VITE_BRAND_KERNEL_EN'),
  engineNameZh: readEnv('VITE_BRAND_ENGINE_ZH'),
  browserNameZh: readEnv('VITE_BRAND_BROWSER_ZH'),
  browserNameEn: readEnv('VITE_BRAND_BROWSER_EN'),
  helperNameZh: readEnv('VITE_BRAND_HELPER_ZH'),
});

export function brandShellLabel(shellKind: LocalBridgeShellKind | undefined): string {
  return formatShellKindLabel(shellKind, BRAND);
}

export function brandKernelLabel(kernelVersion?: string): string {
  return formatKernelVersionLabel(kernelVersion, BRAND);
}
