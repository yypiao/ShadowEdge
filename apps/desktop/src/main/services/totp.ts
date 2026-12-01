import { createHmac } from 'node:crypto';
import { ShadowEdgeError } from '@shadowedge/core';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function normalizeTotpSecret(value: string): string {
  let candidate = value.trim();
  if (/^otpauth:\/\//i.test(candidate)) {
    try {
      const uri = new URL(candidate);
      if (uri.protocol !== 'otpauth:' || uri.host !== 'totp') throw new Error('仅支持 TOTP');
      candidate = uri.searchParams.get('secret') ?? '';
    } catch (error) {
      throw new ShadowEdgeError('E_ACCOUNT_TOTP_INVALID', '二步验证链接无效', { cause: error });
    }
  }
  const normalized = candidate.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (normalized.length > 1024 || !/^[A-Z2-7]+$/.test(normalized)) {
    throw new ShadowEdgeError('E_ACCOUNT_TOTP_INVALID', '请输入有效的 Base32 二步验证密钥或 otpauth:// 链接');
  }
  const key = decodeBase32(normalized);
  if (key.length < 10 || key.length > 128) {
    throw new ShadowEdgeError('E_ACCOUNT_TOTP_INVALID', '二步验证密钥解码后需为 10–128 字节');
  }
  return normalized;
}

export function generateTotp(
  secret: string,
  timestampMs: number,
  settings: { digits: 6 | 8; period: 30 },
): string {
  const normalized = normalizeTotpSecret(secret);
  const counter = BigInt(Math.floor(timestampMs / 1000 / settings.period));
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(counter);
  const digest = createHmac('sha1', decodeBase32(normalized)).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % (10 ** settings.digits)).padStart(settings.digits, '0');
}

function decodeBase32(value: string): Buffer {
  let bits = 0;
  let buffer = 0;
  const output: number[] = [];
  for (const character of value) {
    const index = ALPHABET.indexOf(character);
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >>> bits) & 0xff);
    }
  }
  return Buffer.from(output);
}
