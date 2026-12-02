import { spawnSync } from 'node:child_process';
import { ShadowEdgeError } from '@shadowedge/core';

const TIMEOUT_MS = 5_000;

function validateLabel(value: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error('Keychain 标识包含非法字符');
}

export function readMacOsKeychainSecret(service: string, account: string): string | undefined {
  validateLabel(service);
  validateLabel(account);
  const result = spawnSync('/usr/bin/security', [
    'find-generic-password', '-a', account, '-s', service, '-w',
  ], { encoding: 'utf8', timeout: TIMEOUT_MS });
  if (result.error) {
    throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '读取 macOS Keychain 超时或失败', { cause: result.error });
  }
  if (result.status === 44) return undefined;
  if (result.status !== 0) throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '无法读取 macOS Keychain');
  return result.stdout.trim();
}

export function writeMacOsKeychainSecret(service: string, account: string, secret: string): void {
  validateLabel(service);
  validateLabel(account);
  if (!/^[0-9a-fA-F]{64}$/.test(secret)) throw new Error('Keychain KEK 格式无效');
  // security 的裸 -w 会从终端交互读取；交互模式通过 stdin 接收完整命令，既不阻塞也不泄露到进程参数。
  const result = spawnSync('/usr/bin/security', ['-i'], {
    input: `add-generic-password -U -a ${account} -s ${service} -w ${secret}\n`,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) {
    throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '无法写入 macOS Keychain', { cause: result.error });
  }
}
