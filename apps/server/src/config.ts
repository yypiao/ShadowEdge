import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function loadRepositoryEnv(): void {
  const candidates = [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z][A-Z0-9_]*)=(.*)\s*$/);
      if (!match || process.env[match[1]!] !== undefined) continue;
      const value = match[2]!.trim();
      process.env[match[1]!] = value.replace(/^(['"])(.*)\1$/, '$2');
    }
    return;
  }
}

loadRepositoryEnv();

function bool(value: string | undefined, fallback: boolean): boolean {
  return value === undefined ? fallback : value.toLowerCase() === 'true';
}

export const config = {
  port: Number(process.env.PORT ?? 8787),
  corsOrigin: process.env.CORS_ORIGIN?.split(',').map((value) => value.trim()).filter(Boolean) ?? false,
  databaseUrl: process.env.DATABASE_URL ?? '',
  jwtSecret: process.env.JWT_SECRET ?? '',
  syncMasterKey: process.env.SYNC_MASTER_KEY ?? '',
  smtpUrl: process.env.SMTP_URL ?? '',
  mailFrom: process.env.MAIL_FROM ?? 'ShadowEdge <no-reply@localhost>',
  requireEmailVerification: bool(process.env.AUTH_REQUIRE_EMAIL_VERIFICATION, false),
  accessTokenSeconds: 15 * 60,
  refreshTokenSeconds: 30 * 24 * 60 * 60,
};

export function validateProductionConfig(): void {
  if (!config.databaseUrl) throw new Error('DATABASE_URL 未配置');
  if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET 至少需要 32 个字符');
  if (config.syncMasterKey && !/^[a-fA-F0-9]{64}$/.test(config.syncMasterKey)) {
    throw new Error('SYNC_MASTER_KEY 必须为 64 位十六进制字符串');
  }
  if (config.requireEmailVerification && !config.smtpUrl) {
    throw new Error('启用邮箱验证时必须配置 SMTP_URL');
  }
}
