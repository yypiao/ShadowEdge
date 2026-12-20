import { describe, expect, it } from 'vitest';
import type { FingerprintDatabase } from '../src/index.js';
import {
  BUILTIN_CATALOG_VERSION,
  CURRENT_CATALOG_VERSION,
  FINGERPRINT_PORTRAIT_VERSION_V3,
  auditFingerprint,
  createFingerprintDatabase,
  generateFingerprint,
  registerFingerprintCatalog,
  syncUserAgentData,
} from '../src/index.js';

function catalogDb(userAgent: string): FingerprintDatabase {
  const base = createFingerprintDatabase();
  const appleGpu = base.webglVendors.find((gpu) => gpu.platforms?.includes('macos'));
  if (!appleGpu) throw new Error('test database is missing a macOS GPU');
  return {
    ...base,
    userAgents: { ...base.userAgents, macos: [userAgent] },
    uaDatas: { ...base.uaDatas, macos: [base.uaDatas.macos[0]!] },
    webglVendors: [appleGpu],
  };
}

const v1UserAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const v2UserAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

registerFingerprintCatalog('test-catalog-v1', catalogDb(v1UserAgent));
registerFingerprintCatalog('test-catalog-v2', catalogDb(v2UserAgent));

const retryCatalog = catalogDb(v1UserAgent);
retryCatalog.webglVendors = [
  {
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)',
    platforms: ['windows'],
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    platforms: ['windows'],
  },
];
registerFingerprintCatalog('test-catalog-v3-retry', retryCatalog);

const impossibleCatalog = catalogDb(v1UserAgent);
impossibleCatalog.webglVendors = [retryCatalog.webglVendors[0]!];
registerFingerprintCatalog('test-catalog-v3-impossible', impossibleCatalog);

describe('generateFingerprint', () => {
  it('同一 seed 必须产出完全相同的画像', () => {
    const a = generateFingerprint({ seed: 'seed-alpha' });
    const b = generateFingerprint({ seed: 'seed-alpha' });
    expect(a).toEqual(b);
  });

  it('v2 画像可复现且通过自身审计，同时不改变 seed 抽取的其他维度', () => {
    const options = {
      seed: 'seed-v2-compat',
      platform: 'macos' as const,
      overrides: {
        webgl: {
          vendor: 'Google Inc. (Apple)',
          renderer: 'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)',
          noise: 'noise' as const,
        },
      },
    };
    const v1 = generateFingerprint(options);
    const a = generateFingerprint({ ...options, portraitVersion: 2 });
    const b = generateFingerprint({ ...options, portraitVersion: 2 });
    expect(a).toEqual(b);
    expect(a.portraitVersion).toBe(2);
    expect(a.userAgentData).toMatchObject({ architecture: 'arm', platformVersion: '14.6.0' });
    expect({ ...a, portraitVersion: undefined }).toEqual({
      ...v1,
      userAgentData: {
        ...v1.userAgentData,
        architecture: 'arm',
        platformVersion: '14.6.0',
      },
    });
    expect(auditFingerprint(a)).toMatchObject({ consistent: true, issues: [] });
  });

  it('不同 seed 产出不同画像', () => {
    const seeds = Array.from({ length: 50 }, (_, i) => `seed-${i}`);
    const signatures = seeds.map((seed) => {
      const fp = generateFingerprint({ seed });
      return JSON.stringify([fp.userAgent, fp.screen, fp.webgl, fp.timezone, fp.fonts]);
    });
    expect(new Set(signatures).size).toBeGreaterThan(30);
  });

  it('macOS 平台不应出现触摸点', () => {
    for (let i = 0; i < 20; i += 1) {
      const fp = generateFingerprint({ seed: `mac-${i}`, platform: 'macos' });
      expect(fp.hardware.maxTouchPoints).toBe(0);
    }
  });

  it('screen.availHeight 应小于 height（留出任务栏）', () => {
    for (let i = 0; i < 20; i += 1) {
      const fp = generateFingerprint({ seed: `screen-${i}` });
      expect(fp.screen.availHeight).toBeLessThan(fp.screen.height);
    }
  });

  it('overrides 应覆盖生成值', () => {
    const fp = generateFingerprint({ seed: 'x', overrides: { timezone: 'Asia/Singapore' } });
    expect(fp.timezone).toBe('Asia/Singapore');
  });

  it('显式使用内置快照时应记录对应 catalog 版本', () => {
    expect(
      generateFingerprint({ seed: 'catalog-default', catalogVersion: BUILTIN_CATALOG_VERSION })
        .catalogVersion,
    ).toBe(BUILTIN_CATALOG_VERSION);
  });

  it('指定 catalog 版本时使用对应快照并写入画像', () => {
    const fp = generateFingerprint({
      seed: 'catalog-explicit',
      platform: 'macos',
      catalogVersion: 'test-catalog-v1',
    });
    expect(fp.catalogVersion).toBe('test-catalog-v1');
    expect(fp.userAgent).toBe(v1UserAgent);
  });

  it('未注册的 catalog 版本应拒绝生成', () => {
    expect(() =>
      generateFingerprint({ seed: 'catalog-missing', catalogVersion: 'missing-catalog' }),
    ).toThrow(expect.objectContaining({ code: 'E_FINGERPRINT_CATALOG_NOT_FOUND' }));
  });
});

describe('auditFingerprint', () => {
  it('未篡改的画像应通过审计', () => {
    expect(auditFingerprint(generateFingerprint({ seed: 'audit-ok' })).consistent).toBe(true);
  });

  it('被篡改的 userAgent 应被检出', () => {
    const fp = generateFingerprint({ seed: 'audit-bad' });
    const result = auditFingerprint({ ...fp, userAgent: 'tampered' });
    expect(result.consistent).toBe(false);
    expect(result.issues.join()).toContain('userAgent');
  });

  it('被篡改的 UA-CH 品牌应被检出', () => {
    const fp = generateFingerprint({ seed: 'audit-ua-ch' });
    const result = auditFingerprint({
      ...fp,
      userAgentData: { ...fp.userAgentData, brands: [{ brand: 'Google Chrome', version: '99' }] },
    });
    expect(result.consistent).toBe(false);
    expect(result.issues.join()).toContain('userAgentData');
  });

  it('审计应自动使用画像记录的 catalog 版本', () => {
    const fp = generateFingerprint({
      seed: 'catalog-audit-v1',
      platform: 'macos',
      catalogVersion: 'test-catalog-v1',
    });
    const result = auditFingerprint(fp);
    expect(result.consistent).toBe(true);
    expect(fp.userAgent).toBe(v1UserAgent);
  });

  it('新版 catalog 注册后不影响旧版画像审计', () => {
    const oldProfile = generateFingerprint({
      seed: 'catalog-isolation',
      platform: 'macos',
      catalogVersion: 'test-catalog-v1',
    });
    const newProfile = generateFingerprint({
      seed: 'catalog-isolation',
      platform: 'macos',
      catalogVersion: 'test-catalog-v2',
    });
    expect(newProfile.userAgent).toBe(v2UserAgent);
    expect(auditFingerprint(oldProfile).consistent).toBe(true);
    expect(oldProfile.userAgent).toBe(v1UserAgent);
  });

  it('缺少 catalogVersion 的历史画像应回退内置快照', () => {
    const legacy = { ...generateFingerprint({ seed: 'legacy-catalog' }) };
    delete legacy.catalogVersion;
    expect(auditFingerprint(legacy).consistent).toBe(true);
  });

  it('未知 catalog 版本应判定不一致', () => {
    const fp = generateFingerprint({ seed: 'catalog-unknown' });
    const result = auditFingerprint({ ...fp, catalogVersion: 'missing-catalog' });
    expect(result.consistent).toBe(false);
    expect(result.issues.join()).toContain('catalogVersion');
  });
});

describe('v3 设备一致性', () => {
  it.each(['windows', 'macos', 'linux'] as const)(
    '%s：大量随机 seed 均可复现并通过完整审计',
    (platform) => {
      for (let i = 0; i < 100; i += 1) {
        const seed = `v3-matrix-${platform}-${i}`;
        const fp = generateFingerprint({
          seed,
          platform,
          catalogVersion: CURRENT_CATALOG_VERSION,
          portraitVersion: FINGERPRINT_PORTRAIT_VERSION_V3,
        });
        expect(fp.portraitVersion).toBe(3);
        expect(
          generateFingerprint({
            seed,
            platform,
            catalogVersion: CURRENT_CATALOG_VERSION,
            portraitVersion: FINGERPRINT_PORTRAIT_VERSION_V3,
          }),
        ).toEqual(fp);
        const audit = auditFingerprint(fp);
        expect(audit.issues, `${seed}: ${audit.issues.join('；')}`).toEqual([]);
        expect(audit.consistent).toBe(true);
      }
    },
  );

  it('M1 Pro 的所有随机候选都使用 8/10 逻辑处理器与 16/32GB 内存', () => {
    for (let i = 0; i < 60; i += 1) {
      const fp = generateFingerprint({
        seed: `v3-m1-pro-${i}`,
        platform: 'macos',
        catalogVersion: 'test-catalog-v1',
        portraitVersion: FINGERPRINT_PORTRAIT_VERSION_V3,
      });
      expect(fp.webgl.renderer).toContain('Apple M1 Pro');
      expect([8, 10]).toContain(fp.hardware.hardwareConcurrency);
      expect([16, 32]).toContain(fp.hardware.deviceMemoryGb);
      expect(auditFingerprint(fp).consistent).toBe(true);
    }
  });

  it('首个候选矛盾时使用派生 seed 确定性重选，而不是输出矛盾画像', () => {
    let initialSeed: string | undefined;
    for (let i = 0; i < 20; i += 1) {
      const seed = `v3-retry-search-${i}`;
      const candidate = generateFingerprint({
        seed,
        platform: 'windows',
        catalogVersion: 'test-catalog-v3-retry',
      });
      if (/Apple/.test(candidate.webgl.vendor)) {
        initialSeed = seed;
        break;
      }
    }
    expect(initialSeed).toBeDefined();

    const fp = generateFingerprint({
      seed: initialSeed!,
      platform: 'windows',
      catalogVersion: 'test-catalog-v3-retry',
      portraitVersion: FINGERPRINT_PORTRAIT_VERSION_V3,
    });
    expect(fp.seed).toBe(initialSeed);
    expect(fp.webgl.renderer).toContain('RTX 3060');
    expect(auditFingerprint(fp).consistent).toBe(true);
  });

  it('素材本身无法形成合法组合时在有限次尝试后明确失败', () => {
    expect(() =>
      generateFingerprint({
        seed: 'v3-impossible',
        platform: 'windows',
        catalogVersion: 'test-catalog-v3-impossible',
        portraitVersion: FINGERPRINT_PORTRAIT_VERSION_V3,
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'E_FINGERPRINT_INCONSISTENT',
        details: expect.objectContaining({ attempts: 24 }),
      }),
    );
  });
});

describe('syncUserAgentData', () => {
  const base = generateFingerprint({ seed: 'ua-ch-base', platform: 'windows' }).userAgentData;

  it('Edge UA 应产出 Microsoft Edge 品牌与同主版本', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';
    const result = syncUserAgentData(ua, base);
    expect(result.brands).toEqual([
      { brand: 'Chromium', version: '130' },
      { brand: 'Microsoft Edge', version: '130' },
      { brand: 'Not?A_Brand', version: '99' },
    ]);
    expect(result.fullVersion.startsWith('130.')).toBe(true);
  });

  it('Chrome UA 应产出 Google Chrome 品牌与同主版本', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const result = syncUserAgentData(ua, base);
    expect(result.brands).toEqual([
      { brand: 'Chromium', version: '131' },
      { brand: 'Google Chrome', version: '131' },
      { brand: 'Not?A_Brand', version: '99' },
    ]);
    expect(result.fullVersion.startsWith('131.')).toBe(true);
  });

  it('无法解析版本的 UA 应保留素材库默认值', () => {
    expect(syncUserAgentData('tampered', base)).toBe(base);
  });
});
