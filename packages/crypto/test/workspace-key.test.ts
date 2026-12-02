import { describe, expect, it } from 'vitest';
import {
  EnvelopeCrypto, generateDeviceKeyPair, generateRecoveryKey, generateWorkspaceKey,
  deriveProfileStateKey,
  unwrapWorkspaceKeyForDevice, unwrapWorkspaceKeyFromRecovery,
  wrapWorkspaceKeyForDevice, wrapWorkspaceKeyForRecovery,
} from '../src/index.js';

describe('个人工作区密钥', () => {
  it('StateKey 确定性派生但与 WorkspaceKey 用途隔离', () => {
    const workspaceKey = generateWorkspaceKey();
    const stateKey = deriveProfileStateKey(workspaceKey);
    expect(stateKey).toHaveLength(64);
    expect(stateKey).not.toBe(workspaceKey);
    expect(deriveProfileStateKey(workspaceKey)).toBe(stateKey);
    expect(deriveProfileStateKey(generateWorkspaceKey())).not.toBe(stateKey);
  });

  it('使用资源上下文认证密文并拒绝跨资源重放', () => {
    const crypto = new EnvelopeCrypto(generateWorkspaceKey());
    const sealed = crypto.sealContext('secret', 'sync-payload', 'workspace:profile:id:1');
    expect(crypto.unsealContext(sealed.ciphertext, sealed.wrappedKey, sealed.iv, 'sync-payload', 'workspace:profile:id:1')).toBe('secret');
    expect(() => crypto.unsealContext(sealed.ciphertext, sealed.wrappedKey, sealed.iv, 'sync-payload', 'workspace:profile:other:1')).toThrow();
  });

  it('任意随机恢复密钥都不会与分组符冲突', () => {
    for (let index = 0; index < 100; index += 1) {
      const recoveryKey = generateRecoveryKey();
      expect(recoveryKey.replaceAll('-', '')).toMatch(/^[A-Za-z0-9+/]{43}$/);
      const wrapped = wrapWorkspaceKeyForRecovery(generateWorkspaceKey(), recoveryKey, 'workspace-id');
      expect(unwrapWorkspaceKeyFromRecovery(wrapped, recoveryKey, 'workspace-id')).toHaveLength(64);
    }
  });

  it('设备私钥与恢复密钥均可恢复同一个 WorkspaceKey', () => {
    const workspaceKey = generateWorkspaceKey();
    const device = generateDeviceKeyPair();
    const wrapped = wrapWorkspaceKeyForDevice(workspaceKey, device.publicKey);
    expect(wrapped).not.toContain(workspaceKey);
    expect(unwrapWorkspaceKeyForDevice(wrapped, device.privateKey)).toBe(workspaceKey);

    const recoveryKey = generateRecoveryKey();
    const recoveryWrapped = wrapWorkspaceKeyForRecovery(workspaceKey, recoveryKey, 'workspace-id');
    expect(recoveryWrapped).not.toContain(workspaceKey);
    expect(unwrapWorkspaceKeyFromRecovery(recoveryWrapped, recoveryKey, 'workspace-id')).toBe(workspaceKey);
    expect(() => unwrapWorkspaceKeyFromRecovery(recoveryWrapped, generateRecoveryKey(), 'workspace-id')).toThrow();
  });
});
