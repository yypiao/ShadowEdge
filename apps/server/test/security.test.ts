import { describe, expect, it } from 'vitest';
import { hashPassword, randomToken, tokenHash, verifyPassword } from '../src/services/security.js';

describe('账号密码与令牌', () => {
  it('接受 6–128 位密码并使用随机盐', () => {
    const first = hashPassword('778899');
    const second = hashPassword('778899');
    expect(first).not.toBe(second);
    expect(verifyPassword('778899', first)).toBe(true);
    expect(verifyPassword('wrong', first)).toBe(false);
    expect(() => hashPassword('12345')).toThrow();
    expect(() => hashPassword('x'.repeat(129))).toThrow();
  });
  it('只保存令牌哈希', () => {
    const token = randomToken();
    expect(tokenHash(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenHash(token)).not.toContain(token);
  });
});
