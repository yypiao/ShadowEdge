import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BrowserStorageState, ProfileStateSyncInput } from '@shadowedge/core';
import {
  deriveProfileStateKey,
  EnvelopeCrypto,
  generateWorkspaceKey,
} from '@shadowedge/crypto';
import {
  hashProfileStateSyncEnvelope,
  sealProfileStateSyncObject,
  unsealProfileStateSyncObject,
} from '../src/index.js';

const workspaceKey = generateWorkspaceKey();
const stateKey = deriveProfileStateKey(workspaceKey);
const crypto = new EnvelopeCrypto(stateKey);
const input: ProfileStateSyncInput = {
  workspaceId: randomUUID(),
  profileId: randomUUID(),
  deviceId: randomUUID(),
  stateGeneration: 7,
  capturedAt: '2026-12-02T06:00:00.000Z',
  reason: 'close',
};

function state(): BrowserStorageState {
  return {
    cookies: [{
      name: 'session', value: 'cookie-secret', domain: 'example.com', path: '/', expires: -1,
      httpOnly: true, secure: true, sameSite: 'Lax',
    }],
    origins: [{
      origin: 'https://example.com',
      localStorage: [{ name: 'token', value: 'local-secret' }],
      indexedDB: [{ name: 'account', version: 1, stores: [] }],
      opfs: [{ path: 'state.bin', type: 'file', base64: 'AAEC' }],
    }],
    sessionStorage: [{
      url: 'https://example.com/form', origin: 'https://example.com',
      items: [{ name: 'draft', value: 'session-secret' }],
    }],
    openTabs: ['https://example.com/orders', 'https://example.com/settings'],
    history: { database: 'encrypted-history-database' },
  };
}

describe('独立登录态同步代际与 StateKey', () => {
  it('Node 固定哈希向量与服务端 canonical JSON 保持一致', () => {
    const descriptor = {
      workspaceId: '11111111-1111-4111-8111-111111111112',
      profileId: '22222222-2222-4222-8222-222222222222',
      deviceId: '33333333-3333-4333-8333-333333333333',
      stateGeneration: 7,
      capturedAt: '2026-12-03T01:02:07.000Z',
      reason: 'close',
      schemaVersion: 1,
      summary: { cookieCount: 1, originCount: 0, indexedDbCount: 0, opfsFileCount: 0, openTabCount: 0 },
      plaintextBytes: 100,
    } as const;
    expect(hashProfileStateSyncEnvelope(descriptor, {
      ciphertext: 'Y2lwaGVydGV4dA==',
      wrappedKey: 'd3JhcHBlZC1rZXk=',
      iv: 'aXYtdmFsdWU=',
      keyVersion: 1,
      schemaVersion: 1,
    })).toBe('5f768ef778a7d8824033d86306ff2e4f8c5dbf1030d957f23e524e518bb1a367');
  });

  it('完整逻辑状态密文往返，云端元数据只含数量与非敏感坐标', () => {
    const object = sealProfileStateSyncObject(crypto, input, state());
    const serialized = JSON.stringify(object);
    expect(serialized).not.toContain('cookie-secret');
    expect(serialized).not.toContain('local-secret');
    expect(serialized).not.toContain('session-secret');
    expect(serialized).not.toContain('example.com');
    expect(object.descriptor).toMatchObject({
      stateGeneration: 7,
      schemaVersion: 1,
      summary: { cookieCount: 1, originCount: 1, indexedDbCount: 1, opfsFileCount: 1, openTabCount: 2 },
    });
    expect(object.envelope.payloadHash).toBe(hashProfileStateSyncEnvelope(object.descriptor, {
      ciphertext: object.envelope.ciphertext,
      wrappedKey: object.envelope.wrappedKey,
      iv: object.envelope.iv,
      keyVersion: object.envelope.keyVersion,
      schemaVersion: object.envelope.schemaVersion,
    }));
    expect(unsealProfileStateSyncObject(crypto, object)).toEqual({
      descriptor: object.descriptor,
      state: state(),
    });
  });

  it('StateKey 与配置密钥用途隔离，配置密钥不能直接解登录态', () => {
    expect(stateKey).toHaveLength(64);
    expect(stateKey).not.toBe(workspaceKey);
    expect(deriveProfileStateKey(workspaceKey)).toBe(stateKey);
    const object = sealProfileStateSyncObject(crypto, input, state());
    expect(() => unsealProfileStateSyncObject(new EnvelopeCrypto(workspaceKey), object)).toThrowError(
      expect.objectContaining({ code: 'E_CRYPTO_UNSEAL_FAILED' }),
    );
    expect(() => unsealProfileStateSyncObject(new EnvelopeCrypto(generateWorkspaceKey()), object)).toThrowError(
      expect.objectContaining({ code: 'E_CRYPTO_UNSEAL_FAILED' }),
    );
  });

  it.each([
    ['workspaceId', randomUUID()],
    ['profileId', randomUUID()],
    ['deviceId', randomUUID()],
    ['stateGeneration', 8],
    ['schemaVersion', 2],
  ])('跨坐标重放被拒绝：%s', (field, value) => {
    const object = sealProfileStateSyncObject(crypto, input, state());
    object.descriptor = { ...object.descriptor, [field]: value };
    expect(() => unsealProfileStateSyncObject(crypto, object)).toThrowError(
      expect.objectContaining({ code: 'E_SYNC_STATE_INVALID' }),
    );
  });

  it('摘要、正文和展示元数据任一被篡改都失败', () => {
    const object = sealProfileStateSyncObject(crypto, input, state());
    object.descriptor.summary.cookieCount = 999;
    expect(() => unsealProfileStateSyncObject(crypto, object)).toThrowError(
      expect.objectContaining({ code: 'E_SYNC_STATE_INVALID' }),
    );

    const ciphertext = sealProfileStateSyncObject(crypto, input, state());
    ciphertext.envelope.ciphertext = `${ciphertext.envelope.ciphertext.slice(0, -2)}AA`;
    expect(() => unsealProfileStateSyncObject(crypto, ciphertext)).toThrowError(
      expect.objectContaining({ code: 'E_SYNC_STATE_INVALID' }),
    );
  });

  it('半包、非法代际和无效正文长度不会进入恢复流程', () => {
    const object = sealProfileStateSyncObject(crypto, input, state());
    object.descriptor.plaintextBytes += 1;
    expect(() => unsealProfileStateSyncObject(crypto, object)).toThrowError(
      expect.objectContaining({ code: 'E_SYNC_STATE_INVALID' }),
    );
    expect(() => sealProfileStateSyncObject(crypto, { ...input, stateGeneration: 0 }, state())).toThrowError(
      expect.objectContaining({ code: 'E_SYNC_STATE_INVALID' }),
    );
  });
});
