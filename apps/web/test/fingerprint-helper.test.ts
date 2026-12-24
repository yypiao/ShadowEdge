import { describe, expect, it } from 'vitest';
import {
  buildInitialFingerprint,
  dnaColorsFromSeed,
  formatSeedCode,
} from '../src/lib/fingerprint-helper.js';

describe('Web 控制台指纹 DNA 辅助函数', () => {
  it('相同 seed 确定性产出完全一致的 DNA 色条与指纹画像', () => {
    const dna1 = dnaColorsFromSeed('uk-pop-seed-001');
    const dna2 = dnaColorsFromSeed('uk-pop-seed-001');
    expect(dna1).toHaveLength(6);
    expect(dna1).toEqual(dna2);

    const fp1 = buildInitialFingerprint({
      seed: 'uk-pop-seed-001',
      platform: 'macos',
      timezone: 'Europe/London',
      languages: ['en-GB', 'en'],
    });
    const fp2 = buildInitialFingerprint({
      seed: 'uk-pop-seed-001',
      platform: 'macos',
      timezone: 'Europe/London',
      languages: ['en-GB', 'en'],
    });
    expect(fp1).toEqual(fp2);
    expect(fp1.timezone).toBe('Europe/London');
    expect(formatSeedCode('ab12cd34ef56')).toBe('AB12·CD34·EF56');
  });
});
