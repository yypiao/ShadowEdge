import { EnvelopeCrypto } from '@shadowedge/crypto';
import {
  deriveProfileStateKey, generateDeviceKeyPair, unwrapWorkspaceKeyForDevice, type DeviceKeyPair,
} from '@shadowedge/crypto';
import { ShadowEdgeError } from '@shadowedge/core';
import type { Uuid } from '@shadowedge/core';
import type { SecureJsonStore } from './secure-store.js';

interface StoredKeys { device: DeviceKeyPair; workspaceKey?: string }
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
  };
}

export class WorkspaceKeys {
  constructor(private readonly store: SecureJsonStore) {}

  registrationForExisting(workspaceId: Uuid): { publicKey: string } {
    const keys = this.read(workspaceId) ?? { device: generateDeviceKeyPair() };
    this.store.write(workspaceId, keys);
    return { publicKey: JSON.stringify(keys.device.publicKey) };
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
  private read(workspaceId: Uuid): StoredKeys | undefined { return this.store.read(workspaceId, storedKeys) }
}
