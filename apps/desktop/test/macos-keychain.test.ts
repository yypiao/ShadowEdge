import { spawnSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readMacOsKeychainSecret,
  writeMacOsKeychainSecret,
} from '../src/main/services/macos-keychain.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

const security = vi.mocked(spawnSync);
const secret = 'ab'.repeat(32);

function result(status: number, stdout = '') {
  return { pid: 1, output: [], stdout, stderr: '', status, signal: null };
}

beforeEach(() => security.mockReset());

describe('macOS Keychain 非交互访问', () => {
  it('写入通过交互解释器 stdin 传命令，密钥不进入进程参数', () => {
    security.mockReturnValue(result(0));
    writeMacOsKeychainSecret('com.shadowedge.test', 'vault-kek', secret);
    expect(security).toHaveBeenCalledWith('/usr/bin/security', ['-i'], {
      input: `add-generic-password -U -a vault-kek -s com.shadowedge.test -w ${secret}\n`,
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(security.mock.calls[0]?.[1]).not.toContain(secret);
  });

  it('读取与写入都设置超时，超时错误明确抛出', () => {
    security.mockReturnValue({ ...result(null), error: new Error('timed out') });
    expect(() => readMacOsKeychainSecret('com.shadowedge.test', 'vault-kek')).toThrowError(
      expect.objectContaining({ code: 'E_KEYRING_UNAVAILABLE' }),
    );
    expect(security).toHaveBeenCalledWith('/usr/bin/security', expect.any(Array), {
      encoding: 'utf8',
      timeout: 5000,
    });
  });

  it('Keychain 项不存在时返回 undefined', () => {
    security.mockReturnValue(result(44));
    expect(readMacOsKeychainSecret('com.shadowedge.test', 'vault-kek')).toBeUndefined();
  });
});
