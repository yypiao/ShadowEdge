import { describe, expect, it } from 'vitest';
import { passkeyRpMatchesOrigin } from '../src/main/services/passkey-manager.js';

describe('Passkey RP 与账号 Origin 边界', () => {
  it('允许当前主机及其父域，拒绝无关站点和伪造后缀', () => {
    expect(passkeyRpMatchesOrigin('login.example.com', 'https://login.example.com')).toBe(true);
    expect(passkeyRpMatchesOrigin('example.com', 'https://login.example.com')).toBe(true);
    expect(passkeyRpMatchesOrigin('localhost', 'http://localhost:3000')).toBe(true);
    expect(passkeyRpMatchesOrigin('example.com', 'https://evil-example.com')).toBe(false);
    expect(passkeyRpMatchesOrigin('other.com', 'https://login.example.com')).toBe(false);
    expect(passkeyRpMatchesOrigin('sub.login.example.com', 'https://login.example.com')).toBe(false);
  });
});
