import { describe, expect, it } from 'vitest';
import { generateTotp, normalizeTotpSecret } from '../src/main/services/totp.js';

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('RFC 6238 TOTP', () => {
  it('通过 RFC SHA-1 标准向量', () => {
    const vectors = [
      [59_000, '94287082'],
      [1_111_111_109_000, '07081804'],
      [1_111_111_111_000, '14050471'],
      [1_234_567_890_000, '89005924'],
      [2_000_000_000_000, '69279037'],
      [20_000_000_000_000, '65353130'],
    ] as const;
    for (const [timestamp, expected] of vectors) {
      expect(generateTotp(RFC_SECRET, timestamp, { digits: 8, period: 30 })).toBe(expected);
    }
  });

  it('接受带空格的小写密钥和 otpauth 链接，拒绝无效输入', () => {
    const lower = RFC_SECRET.toLowerCase();
    expect(normalizeTotpSecret(`${lower.slice(0, 8)} ${lower.slice(8)}`)).toBe(RFC_SECRET);
    expect(normalizeTotpSecret(`otpauth://totp/Shop:alice?secret=${lower}&issuer=Shop`)).toBe(RFC_SECRET);
    for (const invalid of ['', 'not-a-secret', 'ABC1', 'otpauth://hotp/Shop?secret=' + RFC_SECRET]) {
      expect(() => normalizeTotpSecret(invalid)).toThrowError(expect.objectContaining({
        code: 'E_ACCOUNT_TOTP_INVALID',
      }));
    }
  });
});
