import { describe, expect, it } from 'vitest';
import {
  JUEJIE_NATIVE_HOST_NAME,
  JUEJIE_OFFICIAL_EXTENSION_ID,
  NativeMessageDecoder,
  encodeNativeMessage,
  isOriginAllowedForDaemon,
  parseAllowedConsoleOrigins,
} from '../src/daemon-protocol.js';

describe('daemon-protocol', () => {
  it('encodes and decodes Native Messaging frames across fragmented chunks and UTF-8 payloads', () => {
    const decoder = new NativeMessageDecoder();
    const m1 = { kind: 'invoke', id: '1', channel: 'runtime:getCapabilities', note: '钧界无Electron壳' };
    const m2 = { kind: 'event', event: 'runtime:profileStatus', payload: { profileId: 'p1', status: 'running' } };

    const f1 = encodeNativeMessage(m1);
    const f2 = encodeNativeMessage(m2);
    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    const decoded: unknown[] = [];
    for (let i = 0; i < combined.byteLength; i += 3) {
      decoded.push(...decoder.push(combined.subarray(i, Math.min(i + 3, combined.byteLength))));
    }

    expect(decoded).toEqual([m1, m2]);
  });

  it('rejects zero-length or oversized frames', () => {
    const decoder = new NativeMessageDecoder(64);
    const bad = new Uint8Array(4);
    new DataView(bad.buffer).setUint32(0, 128, true);
    expect(() => decoder.push(bad)).toThrow(/Invalid native message frame length/);

    const zero = new Uint8Array(4);
    new DataView(zero.buffer).setUint32(0, 0, true);
    expect(() => decoder.push(zero)).toThrow(/Invalid native message frame length/);
  });

  it('validates allowed origins and preserves official extension identity', () => {
    expect(JUEJIE_NATIVE_HOST_NAME).toBe('com.juejie.local_daemon');
    expect(JUEJIE_OFFICIAL_EXTENSION_ID).toMatch(/^[a-p]{32}$/);

    const allowed = parseAllowedConsoleOrigins('http://192.168.50.118:5178, not-a-url, javascript:alert(1)');
    expect(isOriginAllowedForDaemon('http://127.0.0.1:5178', allowed)).toBe(true);
    expect(isOriginAllowedForDaemon('http://192.168.50.118:5178', allowed)).toBe(true);
    expect(isOriginAllowedForDaemon('https://br.lankun.xyz', allowed)).toBe(true);
    expect(isOriginAllowedForDaemon('https://evil.example', allowed)).toBe(false);
    expect(isOriginAllowedForDaemon(undefined, allowed)).toBe(false);
  });
});
