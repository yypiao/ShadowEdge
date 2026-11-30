import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EnvelopeCrypto, generateWorkspaceKey } from '@shadowedge/crypto';
import { hashSyncManifest, sealSyncObject, unsealSyncObject } from '../src/index.js';

describe('逐资源同步密文', () => {
  it('往返解密、校验清单并拒绝篡改', () => {
    const crypto = new EnvelopeCrypto(generateWorkspaceKey());
    const workspaceId = randomUUID();
    const object = sealSyncObject(crypto, workspaceId, 'profile', randomUUID(), 1, { name: '环境 A', password: '秘密' });
    expect(object.envelope.ciphertext).not.toContain('环境 A');
    expect(unsealSyncObject(crypto, object)).toEqual({ name: '环境 A', password: '秘密' });
    expect(hashSyncManifest([object])).toHaveLength(64);
    object.envelope.ciphertext = `${object.envelope.ciphertext.slice(0, -2)}AA`;
    expect(() => unsealSyncObject(crypto, object)).toThrow();
  });
});
