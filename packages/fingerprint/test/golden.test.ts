import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CURRENT_FINGERPRINT_INJECTION_VERSION,
  FINGERPRINT_INJECTION_VERSION_V1,
  resolveFingerprintInjectionVersion,
  type FingerprintInjectionVersion,
  type FingerprintProfile,
  type Platform,
} from '@shadowedge/core';
import {
  buildInjectionScript,
  CURRENT_CATALOG_VERSION,
  generateFingerprint,
  auditFingerprint,
  type InjectionOptions,
} from '../src/index.js';

interface GoldenFixture {
  id: string;
  seed: string;
  platform: Platform;
  enforcePlatformGpu: boolean;
  catalogVersion: string;
  catalogSha256: string;
  injectionVersion: FingerprintInjectionVersion;
  kernelVersion: string;
  profile: FingerprintProfile;
  injectionSha256: Record<'shield' | 'kernel', string>;
}

interface GoldenDocument {
  schemaVersion: 1;
  fixtures: GoldenFixture[];
}

// SAFETY: JSON 是发布冻结的测试输入；下列逐字段相等与摘要断言会在使用前验证完整结构。
const golden = JSON.parse(
  readFileSync(new URL('./fixtures/fingerprint-v1.json', import.meta.url), 'utf8'),
) as GoldenDocument;
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const strategies: Record<keyof GoldenFixture['injectionSha256'], InjectionOptions> = {
  shield: { serviceWorker: 'shield' },
  kernel: {
    serviceWorker: 'kernel',
    coveredByKernel: ['screen', 'webgl', 'audio'],
  },
};

describe('跨应用版本指纹 golden 闸门', () => {
  it('冻结至少两个历史版本以及当前新店版本', () => {
    expect(golden.schemaVersion).toBe(1);
    expect(golden.fixtures.length).toBeGreaterThanOrEqual(3);
    expect(new Set(golden.fixtures.map((fixture) => fixture.catalogVersion)).size).toBe(
      golden.fixtures.length,
    );
    expect(golden.fixtures.some((fixture) => fixture.catalogVersion === CURRENT_CATALOG_VERSION)).toBe(true);
    for (const fixture of golden.fixtures) {
      expect(fixture.kernelVersion).toBe(fixture.catalogVersion);
      expect(fixture.injectionVersion).toBe(FINGERPRINT_INJECTION_VERSION_V1);
    }
  });

  it.each(golden.fixtures)('$id：完整画像与 catalog 不漂移', (fixture) => {
    const catalog = readFileSync(
      new URL(`../catalog/chrome-${fixture.catalogVersion}.json`, import.meta.url),
      'utf8',
    );
    expect(sha256(catalog)).toBe(fixture.catalogSha256);

    // 一次完整对象比较覆盖 UA/CH、屏幕、WebGL、Canvas、Audio、字体、WebRTC 等所有维度。
    const actual = generateFingerprint({
      seed: fixture.seed,
      platform: fixture.platform,
      catalogVersion: fixture.catalogVersion,
      enforcePlatformGpu: fixture.enforcePlatformGpu,
    });
    expect(actual).toEqual(fixture.profile);
    expect(auditFingerprint(actual).consistent).toBe(true);
  });

  it.each(golden.fixtures)('$id：Window/Worker 注入算法逐字节稳定', (fixture) => {
    for (const [name, options] of Object.entries(strategies)) {
      const strategy = name as keyof typeof strategies;
      const script = buildInjectionScript(fixture.profile, {
        ...options,
        algorithmVersion: fixture.injectionVersion,
      });
      expect(sha256(script), `${fixture.id}/${strategy}`).toBe(fixture.injectionSha256[strategy]);
    }
  });

  it('旧环境缺省固定为 v1，未知算法必须显式迁移而不是静默采用新版', () => {
    expect(resolveFingerprintInjectionVersion(undefined)).toBe(FINGERPRINT_INJECTION_VERSION_V1);
    expect(CURRENT_FINGERPRINT_INJECTION_VERSION).toBe(FINGERPRINT_INJECTION_VERSION_V1);
    expect(() => resolveFingerprintInjectionVersion('v2')).toThrowError(
      expect.objectContaining({ code: 'E_FINGERPRINT_VERSION_UNSUPPORTED' }),
    );
  });
});
