import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecureJsonStore } from '../src/main/services/secure-store.js';

const directories: string[] = [];
afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
  delete process.env.SHADOWEDGE_INSECURE_SECRET_STORE;
});

describe('桌面安全 JSON 存储', () => {
  it('长令牌只以密文落盘并可按上下文读回', () => {
    process.env.SHADOWEDGE_INSECURE_SECRET_STORE = '1';
    const directory = mkdtempSync(join(tmpdir(), 'shadowedge-secure-store-'));
    directories.push(directory);
    const store = new SecureJsonStore(directory, 'test-auth');
    const secret = `token-${'x'.repeat(2048)}`;
    store.write('session', { token: secret, index: 7 });
    const files = readFileSync(join(directory, 'secure', 'test-auth-session.json'), 'utf8');
    expect(files).not.toContain(secret);
    expect(store.read('session', (value) => value as { token: string; index: number })).toEqual({ token: secret, index: 7 });
    expect(new SecureJsonStore(directory, 'other').read('session', (value) => value)).toBeUndefined();
    store.delete('session');
    expect(store.read('session', (value) => value)).toBeUndefined();
  });
});
