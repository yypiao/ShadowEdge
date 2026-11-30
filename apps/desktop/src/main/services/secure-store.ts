import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ShadowEdgeError } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';

interface StoredEnvelope { version: 1; ciphertext: string; wrappedKey: string; iv: string }

/**
 * Keychain 只保存 64 字符的保险箱 KEK，避免 security 交互输入的长度限制。
 * 登录令牌、设备私钥与工作区密钥使用独立上下文加密后写入 0600 文件。
 */
export class SecureJsonStore {
  private crypto?: EnvelopeCrypto;
  constructor(private readonly dataDir: string, private readonly namespace: string) {}

  read<T>(key: string, validate: (value: unknown) => T): T | undefined {
    const path = this.path(key);
    if (!existsSync(path)) return undefined;
    try {
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
      const envelope = parseEnvelope(value);
      const plaintext = this.vault().unsealContext(
        envelope.ciphertext, envelope.wrappedKey, envelope.iv, 'auth-token', this.context(key),
      );
      return validate(JSON.parse(plaintext));
    } catch { return undefined; }
  }

  write(key: string, value: unknown): void {
    const directory = join(this.dataDir, 'secure');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = this.path(key);
    const temporary = `${path}.tmp`;
    const envelope: StoredEnvelope = { version: 1, ...this.vault().sealContext(JSON.stringify(value), 'auth-token', this.context(key)) };
    writeFileSync(temporary, JSON.stringify(envelope), { mode: 0o600 });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  }

  delete(key: string): void { rmSync(this.path(key), { force: true }); }

  private path(key: string): string { return join(this.dataDir, 'secure', `${this.namespace}-${safeKey(key)}.json`) }
  private context(key: string): string { return `${this.namespace}:${key}` }

  private vault(): EnvelopeCrypto {
    if (this.crypto) return this.crypto;
    const directory = join(this.dataDir, 'secure');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const keyPath = join(directory, `${this.namespace}-vault.key`);
    let hex: string | undefined;
    if (process.platform === 'darwin' && !process.env.SHADOWEDGE_INSECURE_SECRET_STORE) {
      const service = `com.shadowedge.desktop.${this.namespace}`;
      const found = spawnSync('/usr/bin/security', ['find-generic-password', '-a', 'vault-kek', '-s', service, '-w'], { encoding: 'utf8' });
      if (found.error || (found.status !== 0 && found.status !== 44)) throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '无法读取 macOS Keychain', { cause: found.error });
      hex = found.status === 0 ? found.stdout.trim() : undefined;
      if (!hex && existsSync(keyPath)) hex = readFileSync(keyPath, 'utf8').trim();
      if (!hex) hex = randomBytes(32).toString('hex');
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '安全存储密钥格式无效');
      if (found.status !== 0) {
        const written = spawnSync('/usr/bin/security', ['add-generic-password', '-U', '-a', 'vault-kek', '-s', service, '-w'], {
          input: `${hex}\n${hex}\n`, encoding: 'utf8',
        });
        if (written.error || written.status !== 0) throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '无法写入 macOS Keychain', { cause: written.error });
      }
      rmSync(keyPath, { force: true });
    } else {
      hex = existsSync(keyPath) ? readFileSync(keyPath, 'utf8').trim() : randomBytes(32).toString('hex');
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new ShadowEdgeError('E_KEYRING_UNAVAILABLE', '安全存储密钥格式无效');
      if (!existsSync(keyPath)) writeFileSync(keyPath, hex, { mode: 0o600, flag: 'wx' });
      chmodSync(keyPath, 0o600);
    }
    this.crypto = new EnvelopeCrypto(hex);
    return this.crypto;
  }
}

function parseEnvelope(value: unknown): StoredEnvelope {
  if (typeof value !== 'object' || value === null) throw new Error('安全存储格式无效');
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.ciphertext !== 'string' || typeof record.wrappedKey !== 'string' || typeof record.iv !== 'string') {
    throw new Error('安全存储格式无效');
  }
  return { version: 1, ciphertext: record.ciphertext, wrappedKey: record.wrappedKey, iv: record.iv };
}
function safeKey(value: string): string { return value.replace(/[^A-Za-z0-9_.-]/g, '_') }
