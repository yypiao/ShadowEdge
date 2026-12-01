import { describe, expect, it } from 'vitest';
import { generateWorkspaceKey } from '@shadowedge/crypto';
import { createWorkspaceKeyVault, WorkspaceKeyVault } from '../src/services/workspace-key-vault.js';

describe('账号托管工作区密钥', () => {
  it('密文落库且可由同一服务端主密钥还原', () => {
    const vault = new WorkspaceKeyVault('11'.repeat(32));
    const workspaceKey = generateWorkspaceKey();
    const sealed = vault.seal(workspaceKey);
    expect(sealed).not.toContain(workspaceKey);
    expect(vault.open(sealed)).toBe(workspaceKey);
    expect(() => new WorkspaceKeyVault('22'.repeat(32)).open(sealed)).toThrow();
  });

  it('旧部署可由 JWT 密钥派生独立且稳定的同步主密钥', () => {
    const secret = 'a-secure-jwt-secret-with-at-least-32-characters';
    const workspaceKey = generateWorkspaceKey();
    const first = createWorkspaceKeyVault(undefined, secret);
    const second = createWorkspaceKeyVault(undefined, secret);
    expect(second.open(first.seal(workspaceKey))).toBe(workspaceKey);
    expect(() => createWorkspaceKeyVault(undefined, `${secret}-other`).open(first.seal(workspaceKey))).toThrow();
  });
});
