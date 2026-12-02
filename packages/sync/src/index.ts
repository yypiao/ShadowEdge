import { createHash } from 'node:crypto';
import type { SyncCipherEnvelope, SyncObject, SyncResourceType, Uuid } from '@shadowedge/core';
import type { EnvelopeCrypto } from '@shadowedge/crypto';

export * from './profile-state.js';

export function syncContext(workspaceId: Uuid, type: SyncResourceType, id: Uuid, revision: number, schemaVersion: number): string {
  return `${workspaceId}:${type}:${id}:${revision}:schema-${schemaVersion}`;
}
export function hashSyncEnvelope(envelope: Omit<SyncCipherEnvelope, 'payloadHash'>): string {
  return createHash('sha256').update(JSON.stringify({
    ciphertext: envelope.ciphertext, wrappedKey: envelope.wrappedKey, iv: envelope.iv,
    keyVersion: envelope.keyVersion, schemaVersion: envelope.schemaVersion,
  })).digest('hex');
}
export function hashSyncManifest(objects: SyncObject[]): string {
  const canonical = [...objects].sort((a, b) => `${a.resourceType}:${a.resourceId}`.localeCompare(`${b.resourceType}:${b.resourceId}`))
    .map((object) => `${object.resourceType}:${object.resourceId}:${object.revision}:${object.envelope.payloadHash}`);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
export function sealSyncObject(
  crypto: EnvelopeCrypto, workspaceId: Uuid, resourceType: SyncResourceType, resourceId: Uuid,
  revision: number, value: unknown, deleted = false, schemaVersion = 1,
): SyncObject {
  const envelope = crypto.sealContext(JSON.stringify(value), 'sync-payload', syncContext(workspaceId, resourceType, resourceId, revision, schemaVersion));
  return {
    workspaceId, resourceType, resourceId, revision, deleted,
    envelope: { ...envelope, payloadHash: hashSyncEnvelope({ ...envelope, keyVersion: 1, schemaVersion }), keyVersion: 1, schemaVersion },
  };
}
export function unsealSyncObject<T>(crypto: EnvelopeCrypto, object: SyncObject): T {
  if (object.envelope.payloadHash !== hashSyncEnvelope(object.envelope)) throw new Error('同步对象校验和无效');
  const json = crypto.unsealContext(
    object.envelope.ciphertext, object.envelope.wrappedKey, object.envelope.iv, 'sync-payload',
    syncContext(object.workspaceId, object.resourceType, object.resourceId, object.revision, object.envelope.schemaVersion),
  );
  return JSON.parse(json) as T;
}
