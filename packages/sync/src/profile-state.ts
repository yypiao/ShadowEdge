import { createHash } from 'node:crypto';
import {
  PROFILE_STATE_SYNC_KEY_VERSION,
  PROFILE_STATE_SYNC_SCHEMA_VERSION,
  ShadowEdgeError,
} from '@shadowedge/core';
import type {
  BrowserStorageState,
  ProfileStateSummary,
  ProfileStateSyncDescriptor,
  ProfileStateSyncInput,
  ProfileStateSyncObject,
  ProfileStateSyncPayload,
  SyncCipherEnvelope,
} from '@shadowedge/core';
import type { EnvelopeCrypto } from '@shadowedge/crypto';

/** AAD 明确绑定工作区（个人或组织）、环境、设备、schema 和完整状态代际。 */
export function profileStateSyncContext(
  descriptor: Pick<ProfileStateSyncDescriptor,
    'workspaceId' | 'profileId' | 'deviceId' | 'stateGeneration' | 'schemaVersion'>,
): string {
  return JSON.stringify([
    descriptor.workspaceId,
    descriptor.profileId,
    descriptor.deviceId,
    descriptor.stateGeneration,
    descriptor.schemaVersion,
  ]);
}

export function hashProfileStateSyncEnvelope(
  descriptor: ProfileStateSyncDescriptor,
  envelope: Omit<SyncCipherEnvelope, 'payloadHash'>,
): string {
  return createHash('sha256').update(JSON.stringify({ descriptor, envelope })).digest('hex');
}

export function summarizeProfileState(state: BrowserStorageState): ProfileStateSummary {
  return {
    cookieCount: state.cookies.length,
    originCount: state.origins.length,
    indexedDbCount: state.origins.reduce((count, origin) => count + (origin.indexedDB?.length ?? 0), 0),
    opfsFileCount: state.origins.reduce((count, origin) =>
      count + (origin.opfs?.filter((entry) => entry.type === 'file').length ?? 0), 0),
    openTabCount: state.openTabs?.length ?? 0,
  };
}

export function sealProfileStateSyncObject(
  crypto: EnvelopeCrypto,
  input: ProfileStateSyncInput,
  state: BrowserStorageState,
): ProfileStateSyncObject {
  const plaintext = JSON.stringify(state);
  const descriptor: ProfileStateSyncDescriptor = {
    ...input,
    schemaVersion: PROFILE_STATE_SYNC_SCHEMA_VERSION,
    summary: summarizeProfileState(state),
    plaintextBytes: Buffer.byteLength(plaintext, 'utf8'),
  };
  assertDescriptor(descriptor);
  const sealed = crypto.sealContext(
    plaintext,
    'sync-profile-state',
    profileStateSyncContext(descriptor),
  );
  const envelopeWithoutHash = {
    ...sealed,
    keyVersion: PROFILE_STATE_SYNC_KEY_VERSION,
    schemaVersion: PROFILE_STATE_SYNC_SCHEMA_VERSION,
  };
  return {
    descriptor,
    envelope: {
      ...envelopeWithoutHash,
      payloadHash: hashProfileStateSyncEnvelope(descriptor, envelopeWithoutHash),
    },
  };
}

export function unsealProfileStateSyncObject(
  crypto: EnvelopeCrypto,
  object: ProfileStateSyncObject,
): ProfileStateSyncPayload {
  assertDescriptor(object.descriptor);
  const { payloadHash, ...envelope } = object.envelope;
  if (payloadHash !== hashProfileStateSyncEnvelope(object.descriptor, envelope)) {
    throw invalidState('登录态同步对象摘要或元数据已被修改');
  }
  let plaintext: string;
  try {
    plaintext = crypto.unsealContext(
      object.envelope.ciphertext,
      object.envelope.wrappedKey,
      object.envelope.iv,
      'sync-profile-state',
      profileStateSyncContext(object.descriptor),
    );
  } catch (error) {
    throw new ShadowEdgeError('E_CRYPTO_UNSEAL_FAILED', '登录态同步对象无法解封', { cause: error });
  }
  if (Buffer.byteLength(plaintext, 'utf8') !== object.descriptor.plaintextBytes) {
    throw invalidState('登录态同步对象长度与元数据不一致');
  }
  try {
    // SAFETY: 密文已通过 AEAD、摘要、字节数与下列摘要重算验证；完整状态结构在恢复入口再次校验。
    const state = JSON.parse(plaintext) as BrowserStorageState;
    if (JSON.stringify(summarizeProfileState(state)) !== JSON.stringify(object.descriptor.summary)) {
      throw invalidState('登录态同步对象摘要与正文不一致');
    }
    return { descriptor: object.descriptor, state };
  } catch (error) {
    if (error instanceof ShadowEdgeError) throw error;
    throw invalidState('登录态同步对象正文格式无效', error);
  }
}

function assertDescriptor(descriptor: ProfileStateSyncDescriptor): void {
  if (!descriptor || typeof descriptor !== 'object' ||
    !descriptor.summary || typeof descriptor.summary !== 'object') {
    throw invalidState('登录态同步元数据无效');
  }
  const ids = [descriptor.workspaceId, descriptor.profileId, descriptor.deviceId];
  if (ids.some((id) => typeof id !== 'string' || id.length === 0) ||
    !Number.isSafeInteger(descriptor.stateGeneration) || descriptor.stateGeneration <= 0 ||
    descriptor.schemaVersion !== PROFILE_STATE_SYNC_SCHEMA_VERSION ||
    typeof descriptor.capturedAt !== 'string' || !Number.isFinite(Date.parse(descriptor.capturedAt)) ||
    !Number.isSafeInteger(descriptor.plaintextBytes) || descriptor.plaintextBytes <= 0 ||
    Object.values(descriptor.summary).some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw invalidState('登录态同步元数据无效');
  }
}

function invalidState(message: string, cause?: unknown): ShadowEdgeError {
  return new ShadowEdgeError('E_SYNC_STATE_INVALID', message, { cause });
}
