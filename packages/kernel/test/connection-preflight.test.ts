import { describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { connectionPreflightTargets, TIKTOK_CONNECTION_PREFLIGHT_VERSION } from '../src/connection-preflight.js';

function profile(platformTag?: string): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id: 'preflight', orgId: 'local', name: 'preflight', platformTag, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: 'preflight' }), ownerId: 'local', sharedWith: [],
    storage: { userDataDir: 'profiles/preflight', remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
  };
}

describe('平台安全连接预检', () => {
  it('只对 TikTok 返回版本化内置目标，不含凭据、query 或视频内容', () => {
    expect(TIKTOK_CONNECTION_PREFLIGHT_VERSION).toBe('2026-11-11.1');
    const targets = connectionPreflightTargets(profile('tiktok'));
    expect(targets.map((target) => target.host)).toEqual(expect.arrayContaining([
      'open-ttp2.tiktokv.eu', 'mssdk-sg.tiktok.com', 'mcs-va-useast2a.tiktokv.com',
    ]));
    for (const target of targets) {
      expect(target.scheme).toBe('https');
      expect(target.port).toBe(443);
      expect(target.path).toMatch(/^\/[^?#\r\n]*$/);
    }
    expect(connectionPreflightTargets(profile('amazon'))).toEqual([]);
    expect(connectionPreflightTargets(profile())).toEqual([]);
  });
});
