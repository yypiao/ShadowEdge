import { hkdfSync } from 'node:crypto';
import { EnvelopeCrypto } from '@shadowedge/crypto';

interface SealedWorkspaceKey { ciphertext: string; wrappedKey: string; iv: string }

function parseSealedKey(serialized: string): SealedWorkspaceKey {
  const value: unknown = JSON.parse(serialized);
  if (typeof value !== 'object' || value === null) throw new Error('账号工作区密钥格式无效');
  const record = value as Record<string, unknown>;
  if (typeof record.ciphertext !== 'string' || typeof record.wrappedKey !== 'string' || typeof record.iv !== 'string') {
    throw new Error('账号工作区密钥格式无效');
  }
  return { ciphertext: record.ciphertext, wrappedKey: record.wrappedKey, iv: record.iv };
}

/** 服务端托管不等同明文存储：工作区 DEK 由独立服务端 KEK 加密后落库。 */
export class WorkspaceKeyVault {
  private readonly crypto: EnvelopeCrypto;

  constructor(masterKeyHex: string) {
    this.crypto = new EnvelopeCrypto(masterKeyHex);
  }

  seal(workspaceKeyHex: string): string {
    return JSON.stringify(this.crypto.seal(workspaceKeyHex, 'sync-workspace-key'));
  }

  open(sealed: string): string {
    const envelope = parseSealedKey(sealed);
    return this.crypto.unseal(
      envelope.ciphertext, envelope.wrappedKey, envelope.iv, 'sync-workspace-key',
    );
  }
}

export function createWorkspaceKeyVault(masterKeyHex: string | undefined, jwtSecret: string): WorkspaceKeyVault {
  // 旧部署不强制新增环境变量；使用独立 info 派生，避免直接复用 JWT 密钥。
  const key = masterKeyHex || Buffer.from(hkdfSync(
    'sha256', jwtSecret, 'shadowedge-account-sync', 'workspace-key-vault-v1', 32,
  )).toString('hex');
  return new WorkspaceKeyVault(key);
}
