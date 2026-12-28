import type { FingerprintProfile, Platform } from '@shadowedge/core';

const DNA_PALETTE = [
  '#38bdf8',
  '#6366f1',
  '#22d3ee',
  '#10b981',
  '#818cf8',
  '#0ea5e9',
  '#f59e0b',
  '#14b8a6',
] as const;

/** 纯浏览器侧确定性伪随机源（FNV-1a + Mulberry32），零 node:crypto 依赖。 */
function createDeterministicPicker(seed: string) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
}

/** 由指纹 seed 确定性派生 6 段视觉 DNA 色条，同一设备跨端始终一致。 */
export function dnaColorsFromSeed(seed: string): string[] {
  const pick = createDeterministicPicker(seed || 'juejie-default');
  return Array.from({ length: 6 }, () => pick(DNA_PALETTE));
}

export function formatSeedCode(seed: string): string {
  const clean = seed.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().padEnd(12, '0');
  return `${clean.slice(0, 4)}·${clean.slice(4, 8)}·${clean.slice(8, 12)}`;
}

/** 按确定性 Seed 构造符合核心契约的初始指纹画像（支持新建云端店铺环境）。 */
export function buildInitialFingerprint(input: {
  seed: string;
  platform: Platform;
  timezone: string;
  languages: string[];
  webrtcMode?: 'disable' | 'real';
  webglNoise?: 'noise' | 'off';
  canvasNoise?: 'noise' | 'off';
  audioNoise?: 'noise' | 'off';
  clientRectsNoise?: 'noise' | 'off';
  hardwareConcurrency?: number;
  deviceMemoryGb?: number;
}): FingerprintProfile {
  const pick = createDeterministicPicker(input.seed);
  const isMac = input.platform === 'macos';
  const screen = isMac
    ? { width: 1440, height: 900, availWidth: 1440, availHeight: 875, colorDepth: 24, pixelRatio: 2 }
    : { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelRatio: 1 };
  const cores = input.hardwareConcurrency ?? pick([4, 8, 10, 12] as const);
  const mem = input.deviceMemoryGb ?? pick([8, 16] as const);
  const webglNoise = input.webglNoise ?? 'noise';
  return {
    catalogVersion: '2026-11',
    portraitVersion: 3,
    seed: input.seed,
    platform: input.platform,
    userAgent: isMac
      ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
    userAgentData: {
      brands: [
        { brand: 'Chromium', version: '156' },
        { brand: 'Not_A Brand', version: '24' },
      ],
      platform: isMac ? 'macOS' : 'Windows',
      platformVersion: '15.0.0',
      architecture: isMac ? 'arm' : 'x86',
      bitness: '64',
      model: '',
      fullVersion: '156.0.8078.91',
      mobile: false,
    },
    screen,
    viewport: { width: 1280, height: 800 },
    languages: input.languages.length > 0 ? input.languages : ['en-US', 'en'],
    timezone: input.timezone || 'Europe/London',
    hardware: {
      deviceMemoryGb: mem,
      hardwareConcurrency: cores,
      maxTouchPoints: 0,
    },
    webgl: isMac
      ? { vendor: 'Apple Inc.', renderer: 'Apple M3', noise: webglNoise }
      : {
          vendor: 'Google Inc. (NVIDIA)',
          renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0)',
          noise: webglNoise,
        },
    canvas: input.canvasNoise ?? 'noise',
    audio: input.audioNoise ?? 'noise',
    clientRects: input.clientRectsNoise ?? 'noise',
    fonts: {
      mode: 'whitelist',
      families: isMac ? ['Helvetica', 'SF Pro Text', 'Arial'] : ['Segoe UI', 'Arial', 'Calibri'],
    },
    webrtc: { mode: input.webrtcMode ?? 'disable' },
    media: { audioInputs: 1, videoInputs: 1, audioOutputs: 1 },
    disabledFeatures: ['AutomationControlled'],
  };
}
