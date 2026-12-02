import { EnvelopeCrypto } from '@shadowedge/crypto';
import {
  deriveProfileStateKey, generateDeviceKeyPair, generateRecoveryKey, generateWorkspaceKey, recoveryKeyHint,
  unwrapWorkspaceKeyForDevice, unwrapWorkspaceKeyFromRecovery, wrapWorkspaceKeyForDevice,
  wrapWorkspaceKeyForRecovery, type DeviceKeyPair,
} from '@shadowedge/crypto';
import { ShadowEdgeError } from '@shadowedge/core';
import type { Uuid } from '@shadowedge/core';
import type { SecureJsonStore } from './secure-store.js';

interface StoredKeys { device: DeviceKeyPair; workspaceKey?: string; recoveryKey?: string }
function isDeviceKeyPair(value: unknown): value is DeviceKeyPair {
  if (typeof value !== 'object' || value === null) return false;
  const pair = value as Record<string, unknown>;
  const publicKey = pair.publicKey as Record<string, unknown> | undefined;
  const privateKey = pair.privateKey as Record<string, unknown> | undefined;
  return publicKey?.kty === 'OKP' && publicKey.crv === 'X25519' && typeof publicKey.x === 'string' &&
    privateKey?.kty === 'OKP' && privateKey.crv === 'X25519' && privateKey.x === publicKey.x && typeof privateKey.d === 'string';
}
function storedKeys(value: unknown): StoredKeys {
  if (typeof value !== 'object' || value === null || !isDeviceKeyPair((value as Record<string, unknown>).device)) throw new Error('设备密钥格式无效');
  const record = value as Record<string, unknown>;
  const device = record.device;
  if (!isDeviceKeyPair(device)) throw new Error('设备密钥格式无效');
  return {
    device,
    workspaceKey: typeof record.workspaceKey === 'string' ? record.workspaceKey : undefined,
    recoveryKey: typeof record.recoveryKey === 'string' ? record.recoveryKey : undefined,
  };
}

export class WorkspaceKeys {
  constructor(private readonly store: SecureJsonStore) {}

  initialize(workspaceId: Uuid): {
    publicKey: string; wrappedWorkspaceKey: string; recoveryWrappedKey: string; recoveryKeyHint: string;
  } {
    const existing = this.read(workspaceId);
    if (existing?.workspaceKey && existing.recoveryKey) return this.registration(workspaceId, existing);
    const keys: StoredKeys = existing ?? { device: generateDeviceKeyPair() };
    keys.workspaceKey = generateWorkspaceKey();
    keys.recoveryKey = generateRecoveryKey();
    this.store.write(workspaceId, keys);
    return this.registration(workspaceId, keys);
  }

  registrationForExisting(workspaceId: Uuid): { publicKey: string; wrappedWorkspaceKey?: string } {
    const keys = this.read(workspaceId) ?? { device: generateDeviceKeyPair() };
    this.store.write(workspaceId, keys);
    return {
      publicKey: JSON.stringify(keys.device.publicKey),
      wrappedWorkspaceKey: keys.workspaceKey ? wrapWorkspaceKeyForDevice(keys.workspaceKey, keys.device.publicKey) : undefined,
    };
  }

  authorizeWithRecovery(workspaceId: Uuid, recoveryWrappedKey: string, recoveryKeyInput?: string): {
    publicKey: string; wrappedWorkspaceKey: string;
  } {
    const keys = this.read(workspaceId) ?? { device: generateDeviceKeyPair() };
    const recoveryKey = recoveryKeyInput ?? keys.recoveryKey;
    if (!recoveryKey) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '请输入此账号的恢复密钥');
    try { keys.workspaceKey = unwrapWorkspaceKeyFromRecovery(recoveryWrappedKey, recoveryKey, workspaceId); }
    catch (error) { throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '恢复密钥不正确或云端密钥数据已损坏', { cause: error }); }
    keys.recoveryKey = recoveryKey;
    this.store.write(workspaceId, keys);
    return {
      publicKey: JSON.stringify(keys.device.publicKey),
      wrappedWorkspaceKey: wrapWorkspaceKeyForDevice(keys.workspaceKey, keys.device.publicKey),
    };
  }

  acceptDeviceWrappedKey(workspaceId: Uuid, wrappedWorkspaceKey: string): void {
    const keys = this.read(workspaceId);
    if (!keys) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '当前设备私钥不存在');
    keys.workspaceKey = unwrapWorkspaceKeyForDevice(wrappedWorkspaceKey, keys.device.privateKey);
    this.store.write(workspaceId, keys);
  }

  crypto(workspaceId: Uuid): EnvelopeCrypto {
    const key = this.read(workspaceId)?.workspaceKey;
    if (!key) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '当前设备尚未恢复工作区密钥');
    return new EnvelopeCrypto(key);
  }
  profileStateCrypto(workspaceId: Uuid): EnvelopeCrypto {
    const key = this.read(workspaceId)?.workspaceKey;
    if (!key) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '当前设备尚未恢复工作区密钥');
    return new EnvelopeCrypto(deriveProfileStateKey(key));
  }
  hasWorkspaceKey(workspaceId: Uuid): boolean { return Boolean(this.read(workspaceId)?.workspaceKey) }
  recoveryKey(workspaceId: Uuid): string {
    const key = this.read(workspaceId)?.recoveryKey;
    if (!key) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '本机没有保存恢复密钥，请使用首次同步时备份的恢复密钥');
    return key;
  }

  private registration(workspaceId: Uuid, keys: StoredKeys): { publicKey: string; wrappedWorkspaceKey: string; recoveryWrappedKey: string; recoveryKeyHint: string } {
    if (!keys.workspaceKey || !keys.recoveryKey) throw new ShadowEdgeError('E_SYNC_KEY_REQUIRED', '工作区密钥尚未初始化');
    return {
      publicKey: JSON.stringify(keys.device.publicKey),
      wrappedWorkspaceKey: wrapWorkspaceKeyForDevice(keys.workspaceKey, keys.device.publicKey),
      recoveryWrappedKey: wrapWorkspaceKeyForRecovery(keys.workspaceKey, keys.recoveryKey, workspaceId),
      recoveryKeyHint: recoveryKeyHint(keys.recoveryKey),
    };
  }
  private read(workspaceId: Uuid): StoredKeys | undefined { return this.store.read(workspaceId, storedKeys) }
}
