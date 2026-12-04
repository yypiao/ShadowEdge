import { describe, expect, it } from 'vitest';
import {
  EnvelopeCrypto, deriveProfileStateKey, generateDeviceKeyPair, generateWorkspaceKey,
  unwrapWorkspaceKeyForDevice, wrapWorkspaceKeyForDevice,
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

  it('只有对应设备私钥可以解开 WorkspaceKey', () => {
    const workspaceKey = generateWorkspaceKey();
    const device = generateDeviceKeyPair();
    const other = generateDeviceKeyPair();
    const wrapped = wrapWorkspaceKeyForDevice(workspaceKey, device.publicKey);
    expect(wrapped).not.toContain(workspaceKey);
    expect(unwrapWorkspaceKeyForDevice(wrapped, device.privateKey)).toBe(workspaceKey);
    expect(() => unwrapWorkspaceKeyForDevice(wrapped, other.privateKey)).toThrow();
  });
});
