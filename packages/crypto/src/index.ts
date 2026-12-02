import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, pbkdf2Sync, randomBytes,
} from 'node:crypto';

/** 密钥用途标签，防止同一密钥被用于不同目的。 */
export type KeyPurpose =
  'profile-cookie' | 'profile-backup' | 'proxy-secret' | 'account-secret' | 'account-totp-secret' | 'sync-payload' | 'auth-token' |
  'rpa-schedule-input' | 'sync-workspace-key' | 'workspace-backup' | 'profile-state-version' | 'passkey-credential' |
  'sync-profile-state';

/** 信封加密：用一个 KEK（密钥加密密钥）加密若干 DEK（数据加密密钥）。 */
export class EnvelopeCrypto {
  private kek: Buffer;

  constructor(kekHex: string) {
    this.kek = Buffer.from(kekHex, 'hex');
    if (this.kek.length !== 32) {
      throw new Error('KEK 必须为 256 位（64 hex 字符）');
    }
  }

  /** 生成随机 DEK & 加密明文。 */
  seal(
    plaintext: string,
    purpose: KeyPurpose,
  ): { ciphertext: string; wrappedKey: string; iv: string } {
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    const aad = Buffer.from(purpose, 'utf-8');
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    // 用 KEK 包裹 DEK
    const wrapIv = randomBytes(12);
    const wrapCipher = createCipheriv('aes-256-gcm', this.kek, wrapIv);
    const wrappedKey = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
    const wrapTag = wrapCipher.getAuthTag();

    return {
      ciphertext: Buffer.concat([encrypted, tag]).toString('base64'),
      wrappedKey: Buffer.concat([wrappedKey, wrapTag, wrapIv]).toString('base64'),
      iv: iv.toString('base64'),
    };
  }

  /** 解封。 */
  unseal(ciphertext: string, wrappedKey: string, iv: string, purpose: KeyPurpose): string {
    const wrapBuf = Buffer.from(wrappedKey, 'base64');
    const wrapTag = wrapBuf.subarray(-28, -12);
    const wrapIv = wrapBuf.subarray(-12);
    const wrappedDek = wrapBuf.subarray(0, wrapBuf.length - 28);
    const wrapDecipher = createDecipheriv('aes-256-gcm', this.kek, wrapIv);
    wrapDecipher.setAuthTag(wrapTag);
    const dek = Buffer.concat([wrapDecipher.update(wrappedDek), wrapDecipher.final()]);

    const buf = Buffer.from(ciphertext, 'base64');
    const tag = buf.subarray(-16);
    const enc = buf.subarray(0, buf.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(iv, 'base64'));
    const aad = Buffer.from(purpose, 'utf-8');
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return decipher.update(enc, undefined, 'utf-8') + decipher.final('utf-8');
  }

  sealContext(plaintext: string, purpose: KeyPurpose, context: string): { ciphertext: string; wrappedKey: string; iv: string } {
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const aad = Buffer.from(`${purpose}:${context}`, 'utf8');
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    const wrapIv = randomBytes(12);
    const wrapCipher = createCipheriv('aes-256-gcm', this.kek, wrapIv);
    wrapCipher.setAAD(aad);
    const wrappedKey = Buffer.concat([wrapCipher.update(dek), wrapCipher.final(), wrapCipher.getAuthTag(), wrapIv]);
    return { ciphertext: encrypted.toString('base64'), wrappedKey: wrappedKey.toString('base64'), iv: iv.toString('base64') };
  }

  unsealContext(ciphertext: string, wrappedKey: string, iv: string, purpose: KeyPurpose, context: string): string {
    const wrapBuf = Buffer.from(wrappedKey, 'base64');
    const wrapTag = wrapBuf.subarray(-28, -12);
    const wrapIv = wrapBuf.subarray(-12);
    const wrapDecipher = createDecipheriv('aes-256-gcm', this.kek, wrapIv);
    const aad = Buffer.from(`${purpose}:${context}`, 'utf8');
    wrapDecipher.setAAD(aad);
    wrapDecipher.setAuthTag(wrapTag);
    const dek = Buffer.concat([wrapDecipher.update(wrapBuf.subarray(0, wrapBuf.length - 28)), wrapDecipher.final()]);
    const buf = Buffer.from(ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(iv, 'base64'));
    decipher.setAAD(aad);
    decipher.setAuthTag(buf.subarray(-16));
    return decipher.update(buf.subarray(0, -16), undefined, 'utf-8') + decipher.final('utf-8');
  }

}


/** 带资源上下文的新信封。旧 seal/unseal 保持不变，避免历史本地密文失效。 */
export function sealWithContext(
  crypto: EnvelopeCrypto,
  plaintext: string,
  purpose: KeyPurpose,
  context: string,
): { ciphertext: string; wrappedKey: string; iv: string } {
  return crypto.sealContext(plaintext, purpose, context);
}

export function unsealWithContext(
  crypto: EnvelopeCrypto,
  envelope: { ciphertext: string; wrappedKey: string; iv: string },
  purpose: KeyPurpose,
  context: string,
): string {
  return crypto.unsealContext(envelope.ciphertext, envelope.wrappedKey, envelope.iv, purpose, context);
}

export interface DevicePublicKey { kty: 'OKP'; crv: 'X25519'; x: string }
export interface DevicePrivateKey extends DevicePublicKey { d: string }
export interface DeviceKeyPair { publicKey: DevicePublicKey; privateKey: DevicePrivateKey }

export function parseDevicePublicKey(serialized: string): DevicePublicKey {
  const value: unknown = JSON.parse(serialized);
  if (typeof value !== 'object' || value === null) throw new Error('设备公钥格式无效');
  const key = value as Record<string, unknown>;
  if (key.kty !== 'OKP' || key.crv !== 'X25519' || typeof key.x !== 'string' || !key.x) {
    throw new Error('设备公钥格式无效');
  }
  return { kty: 'OKP', crv: 'X25519', x: key.x };
}

function publicKey(value: DevicePublicKey): ReturnType<typeof createPublicKey> {
  return createPublicKey({ key: { kty: value.kty, crv: value.crv, x: value.x }, format: 'jwk' });
}
function privateKey(value: DevicePrivateKey): ReturnType<typeof createPrivateKey> {
  return createPrivateKey({ key: { kty: value.kty, crv: value.crv, x: value.x, d: value.d }, format: 'jwk' });
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  const pair = generateKeyPairSync('x25519');
  const publicJwk = pair.publicKey.export({ format: 'jwk' });
  const privateJwk = pair.privateKey.export({ format: 'jwk' });
  if (publicJwk.kty !== 'OKP' || publicJwk.crv !== 'X25519' || !publicJwk.x || !privateJwk.d) {
    throw new Error('无法生成 X25519 设备密钥');
  }
  return {
    publicKey: { kty: 'OKP', crv: 'X25519', x: publicJwk.x },
    privateKey: { kty: 'OKP', crv: 'X25519', x: publicJwk.x, d: privateJwk.d },
  };
}

interface DeviceWrappedKey {
  version: 1;
  ephemeralPublicKey: DevicePublicKey;
  iv: string;
  ciphertext: string;
}

/** 使用 ephemeral X25519 + HKDF + AES-GCM，私钥永远不会离开本机安全存储。 */
export function wrapWorkspaceKeyForDevice(workspaceKeyHex: string, recipient: DevicePublicKey): string {
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralJwk = ephemeral.publicKey.export({ format: 'jwk' });
  if (ephemeralJwk.kty !== 'OKP' || ephemeralJwk.crv !== 'X25519' || !ephemeralJwk.x) throw new Error('设备临时公钥无效');
  const ephemeralPublicKey: DevicePublicKey = { kty: 'OKP', crv: 'X25519', x: ephemeralJwk.x };
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: publicKey(recipient) });
  const kek = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), `shadowedge-device-wrap-v1:${recipient.x}`, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(Buffer.from(`shadowedge-device:${recipient.x}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(workspaceKeyHex, 'hex')), cipher.final(), cipher.getAuthTag()]);
  const wrapped: DeviceWrappedKey = { version: 1, ephemeralPublicKey, iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64') };
  return JSON.stringify(wrapped);
}

function isDevicePublicKey(value: unknown): value is DevicePublicKey {
  if (typeof value !== 'object' || value === null) return false;
  const key = value as Record<string, unknown>;
  return key.kty === 'OKP' && key.crv === 'X25519' && typeof key.x === 'string';
}

export function unwrapWorkspaceKeyForDevice(wrappedJson: string, recipient: DevicePrivateKey): string {
  const value: unknown = JSON.parse(wrappedJson);
  if (typeof value !== 'object' || value === null) throw new Error('设备密钥包裹格式无效');
  const wrapped = value as Record<string, unknown>;
  if (wrapped.version !== 1 || !isDevicePublicKey(wrapped.ephemeralPublicKey) ||
    typeof wrapped.iv !== 'string' || typeof wrapped.ciphertext !== 'string') throw new Error('设备密钥包裹格式无效');
  const shared = diffieHellman({ privateKey: privateKey(recipient), publicKey: publicKey(wrapped.ephemeralPublicKey) });
  const kek = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), `shadowedge-device-wrap-v1:${recipient.x}`, 32));
  const decipher = createDecipheriv('aes-256-gcm', kek, Buffer.from(wrapped.iv, 'base64'));
  decipher.setAAD(Buffer.from(`shadowedge-device:${recipient.x}`, 'utf8'));
  const input = Buffer.from(wrapped.ciphertext, 'base64');
  decipher.setAuthTag(input.subarray(-16));
  return Buffer.concat([decipher.update(input.subarray(0, -16)), decipher.final()]).toString('hex');
}

export function generateWorkspaceKey(): string { return randomBytes(32).toString('hex'); }

/** StateKey 与配置 WorkspaceKey 做 HKDF 用途隔离；按需派生，不另存第二份长期密钥。 */
export function deriveProfileStateKey(workspaceKeyHex: string): string {
  const workspaceKey = Buffer.from(workspaceKeyHex, 'hex');
  if (workspaceKey.length !== 32) throw new Error('WorkspaceKey 必须为 256 位');
  return Buffer.from(hkdfSync(
    'sha256',
    workspaceKey,
    Buffer.from('shadowedge-profile-state-salt-v1', 'utf8'),
    Buffer.from('shadowedge-profile-state-key-v1', 'utf8'),
    32,
  )).toString('hex');
}

/** 43 位 Base64 密钥分组显示；字符集不含连字符，分隔符可安全去除。 */
export function generateRecoveryKey(): string {
  return randomBytes(32).toString('base64').replaceAll('=', '').match(/.{1,4}/g)?.join('-') ?? (() => { throw new Error('恢复密钥生成失败'); })();
}
export function recoveryKeyHint(recoveryKey: string): string { return recoveryKey.replaceAll('-', '').slice(-4); }
function recoveryKek(recoveryKey: string): string {
  const normalized = recoveryKey.replaceAll('-', '').trim();
  if (!/^[A-Za-z0-9+/]{43}$/.test(normalized)) throw new Error('恢复密钥格式无效');
  const key = Buffer.from(normalized, 'base64');
  if (key.length !== 32) throw new Error('恢复密钥长度无效');
  return key.toString('hex');
}

export function wrapWorkspaceKeyForRecovery(workspaceKeyHex: string, recoveryKey: string, workspaceId: string): string {
  return JSON.stringify(new EnvelopeCrypto(recoveryKek(recoveryKey)).sealContext(workspaceKeyHex, 'sync-workspace-key', workspaceId));
}
export function unwrapWorkspaceKeyFromRecovery(wrappedJson: string, recoveryKey: string, workspaceId: string): string {
  const value: unknown = JSON.parse(wrappedJson);
  if (typeof value !== 'object' || value === null) throw new Error('恢复密钥包裹格式无效');
  const envelope = value as Record<string, unknown>;
  if (typeof envelope.ciphertext !== 'string' || typeof envelope.wrappedKey !== 'string' || typeof envelope.iv !== 'string') {
    throw new Error('恢复密钥包裹格式无效');
  }
  return new EnvelopeCrypto(recoveryKek(recoveryKey)).unsealContext(
    envelope.ciphertext, envelope.wrappedKey, envelope.iv, 'sync-workspace-key', workspaceId,
  );
}

/** 从口令短语派生 256 位 KEK；迭代次数随备份格式保存，便于未来逐步提高。 */
export function deriveKek(
  passphrase: string,
  salt?: string,
  iterations = 210000,
): { kek: string; salt: string } {
  const s = salt ?? randomBytes(16).toString('hex');
  const key = pbkdf2Sync(passphrase, s, iterations, 32, 'sha256');
  return { kek: key.toString('hex'), salt: s };
}
