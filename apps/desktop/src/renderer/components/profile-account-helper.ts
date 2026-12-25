import type { AccountCredential, Uuid } from '@shadowedge/core';

/** 从用户输入中提取 TOTP Base32 密钥，兼容直接密钥和 otpauth:// URI。 */
export function extractTotpSecret(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const secret = parsed.searchParams.get('secret');
      if (secret) return secret.replace(/[\s-]+/g, '').toUpperCase();
    } catch {
      // 回退为原样透传给主进程校验
    }
  }
  return trimmed.replace(/[\s-]+/g, '').toUpperCase();
}

export function resolveAccountOrigin(startupUrls: string[], platformTag?: string): string {
  for (const raw of startupUrls) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) {
        return parsed.origin;
      }
    } catch {
      continue;
    }
  }
  const cleanTag = platformTag?.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (cleanTag) return `https://${cleanTag}.platform.local`;
  return 'https://account.shadowedge.local';
}

export interface SavePlatformAccountParams {
  profileId: Uuid;
  profileName: string;
  platformTag?: string;
  startupUrls: string[];
  existing?: AccountCredential;
  username: string;
  password: string;
  totpSecret: string;
}

/** 将窗口基础设置中的平台账号/密码/2FA秘钥经主进程加密保存，不落明文到 Profile。 */
export async function saveProfilePlatformAccount(params: SavePlatformAccountParams): Promise<boolean> {
  const username = params.username.trim();
  const password = params.password;
  const totpSecret = extractTotpSecret(params.totpSecret);

  if (!username && !password && !totpSecret) return false;
  if (!username) {
    throw new Error('填写登录密码或 2FA 秘钥时，请同时填写平台用户名');
  }
  if (!params.existing && !password) {
    throw new Error('首次保存平台登录账号时，请填写登录密码');
  }

  const origin = params.existing?.origin ?? resolveAccountOrigin(params.startupUrls, params.platformTag);
  const label = params.existing?.label ?? `${params.profileName} 平台账号`;
  await window.shadowedge.api['account:upsert']({
    id: params.existing?.id,
    profileId: params.profileId,
    label,
    kind: params.existing?.kind ?? 'ecommerce',
    tags: params.existing?.tags ?? [],
    origin,
    username,
    usernameSelector: params.existing?.usernameSelector ?? 'input[type="email"], input[name*="user"], input[name*="login"]',
    passwordSelector: params.existing?.passwordSelector ?? 'input[type="password"]',
    submitSelector: params.existing?.submitSelector,
    ...(password ? { password } : {}),
    ...(totpSecret
      ? {
          totp: {
            selector: params.existing?.totp?.selector ?? 'input[autocomplete="one-time-code"], input[name*="otp"], input[name*="code"]',
            digits: params.existing?.totp?.digits ?? 6,
            period: 30,
          },
          totpSecret,
        }
      : params.existing?.totp
        ? { totp: params.existing.totp }
        : {}),
  });
  return true;
}
