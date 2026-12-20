import type { FingerprintProfile, Platform } from '@shadowedge/core';

interface HardwarePolicy {
  /** 该整机/GPU 组合允许的 deviceMemoryGb 上报值。 */
  memory: readonly number[];
  /** hardwareConcurrency 是逻辑处理器数；Apple SoC 与 Intel 超线程不能混用同一范围。 */
  concurrency: readonly number[];
  label: string;
}

interface GpuHardwareRule extends HardwarePolicy {
  platform: Platform;
  pattern: RegExp;
}

const INTEL_UHD_620: HardwarePolicy = {
  // UHD 620 机型最高为 6 核 12 线程；2/4/6 核分别对应 4/8/12 逻辑处理器。
  concurrency: [4, 8, 12],
  memory: [4, 8, 16, 32],
  label: 'Intel UHD Graphics 620 机型',
};

const GPU_HARDWARE_RULES: readonly GpuHardwareRule[] = [
  {
    platform: 'macos',
    pattern: /Apple M1 Pro\b/i,
    // M1 Pro 只有 8/10 核 CPU，内存配置为 16/32GB，不可能出现 16 逻辑处理器或 8GB 版本。
    concurrency: [8, 10],
    memory: [16, 32],
    label: 'Apple M1 Pro 机型',
  },
  {
    platform: 'windows',
    pattern: /Intel\(R\) UHD Graphics 620|\bUHD Graphics 620\b/i,
    ...INTEL_UHD_620,
  },
  {
    // Linux 常用 Mesa 字符串没有 "(R)"，但仍对应同一类 Intel 核显。
    platform: 'linux',
    pattern: /\bUHD Graphics 620\b/i,
    ...INTEL_UHD_620,
  },
];

export function resolveHardwarePolicy(
  platform: Platform,
  webgl: FingerprintProfile['webgl'],
): HardwarePolicy | undefined {
  const text = `${webgl.vendor} ${webgl.renderer}`;
  return GPU_HARDWARE_RULES.find((rule) => rule.platform === platform && rule.pattern.test(text));
}

function nearestAllowed(value: number, allowed: readonly number[]): number {
  return allowed.reduce((best, candidate) => {
    const distance = Math.abs(candidate - value);
    const bestDistance = Math.abs(best - value);
    return distance < bestDistance ? candidate : best;
  }, allowed[0]!);
}

/**
 * 将独立随机得到的硬件档位收敛到 GPU 所代表的真实整机范围。
 * 只在 v3 生成/显式迁移中调用；v1/v2 的 seed 抽取顺序与结果保持不变。
 */
export function alignHardwareToGpu(
  hardware: FingerprintProfile['hardware'],
  platform: Platform,
  webgl: FingerprintProfile['webgl'],
): FingerprintProfile['hardware'] {
  const policy = resolveHardwarePolicy(platform, webgl);
  if (!policy) return { ...hardware };
  return {
    ...hardware,
    deviceMemoryGb: nearestAllowed(hardware.deviceMemoryGb, policy.memory),
    hardwareConcurrency: nearestAllowed(hardware.hardwareConcurrency, policy.concurrency),
  };
}

export function checkKnownHardwarePolicy(profile: FingerprintProfile, issues: string[]): void {
  if ((profile.portraitVersion ?? 1) < 3) return;
  const policy = resolveHardwarePolicy(profile.platform, profile.webgl);
  if (!policy) return;
  if (!policy.memory.includes(profile.hardware.deviceMemoryGb)) {
    issues.push(
      `${policy.label}的 deviceMemoryGb（${profile.hardware.deviceMemoryGb}）不在 ${policy.memory.join('/')} 范围内`,
    );
  }
  if (!policy.concurrency.includes(profile.hardware.hardwareConcurrency)) {
    issues.push(
      `${policy.label}的 hardwareConcurrency（${profile.hardware.hardwareConcurrency}）不在 ${policy.concurrency.join('/')} 范围内`,
    );
  }
}
