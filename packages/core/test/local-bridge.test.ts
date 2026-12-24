import { describe, expect, it } from 'vitest';
import {
  LOCAL_BRIDGE_CHANNELS,
  LOCAL_BRIDGE_EVENTS,
  LOCAL_BRIDGE_IPC_PREFIX,
  toRuntimeBrowserProfile,
  type CloudProfile,
} from '../src/index.js';

describe('LocalBridgeApi & CloudConsole 契约', () => {
  it('LOCAL_BRIDGE_CHANNELS 无重复且不包含业务 CRUD 通道', () => {
    expect(new Set(LOCAL_BRIDGE_CHANNELS).size).toBe(LOCAL_BRIDGE_CHANNELS.length);
    expect(LOCAL_BRIDGE_IPC_PREFIX).toBe('bridge:');
    // 业务 CRUD 全部走云端 HTTP API，不得混入 LocalBridge
    for (const forbidden of [
      'profile:create',
      'profile:update',
      'profile:delete',
      'proxy:upsert',
      'organization:inviteMember',
    ]) {
      expect(LOCAL_BRIDGE_CHANNELS).not.toContain(forbidden);
    }
    expect(LOCAL_BRIDGE_CHANNELS).toContain('runtime:getCapabilities');
    expect(LOCAL_BRIDGE_CHANNELS).toContain('profile:launch');
    expect(LOCAL_BRIDGE_CHANNELS).toContain('account:autofill');
  });

  it('LOCAL_BRIDGE_EVENTS 无重复且覆盖核心运行态推送', () => {
    expect(new Set(LOCAL_BRIDGE_EVENTS).size).toBe(LOCAL_BRIDGE_EVENTS.length);
    expect(LOCAL_BRIDGE_EVENTS).toContain('runtime:profileStatus');
    expect(LOCAL_BRIDGE_EVENTS).toContain('runtime:proxyRouteChanged');
    expect(LOCAL_BRIDGE_EVENTS).toContain('runtime:sessionRevoked');
  });

  it('toRuntimeBrowserProfile 正确保留多跳代理链与指纹字段', () => {
    const cloud: CloudProfile = {
      id: '00000000-0000-4000-8000-000000000001',
      ownerType: 'organization',
      ownerId: '00000000-0000-4000-8000-000000000002',
      name: '英国 POP',
      tags: ['tiktok'],
      favorite: true,
      displayOrder: 1,
      kernel: 'chromium-patched',
      kernelVersion: '156.0.8078.91',
      fingerprint: {
        catalogVersion: '2026-11',
        seed: 'demo-seed',
        platform: 'macos',
        userAgent: 'Mozilla/5.0',
        userAgentData: {
          brands: [{ brand: 'Chromium', version: '156' }],
          platform: 'macOS',
          platformVersion: '15.0.0',
          architecture: 'arm',
          bitness: '64',
          model: '',
          fullVersion: '156.0.8078.91',
          mobile: false,
        },
        screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 875, colorDepth: 24, pixelRatio: 2 },
        viewport: { width: 1280, height: 800 },
        languages: ['en-GB', 'en'],
        timezone: 'Europe/London',
        hardware: { deviceMemoryGb: 8, hardwareConcurrency: 8, maxTouchPoints: 0 },
        webgl: { vendor: 'Apple Inc.', renderer: 'Apple M3', noise: 'noise' },
        canvas: 'noise',
        audio: 'noise',
        clientRects: 'noise',
        fonts: { mode: 'whitelist', families: ['Helvetica'] },
        webrtc: { mode: 'disable' },
        media: { audioInputs: 1, videoInputs: 1, audioOutputs: 1 },
        disabledFeatures: [],
      },
      startupUrls: ['https://seller-uk.tiktok.com'],
      proxyId: '00000000-0000-4000-8000-000000000010',
      proxyUpstreamIds: [
        '00000000-0000-4000-8000-000000000011',
        '00000000-0000-4000-8000-000000000012',
      ],
      backupProxyId: '00000000-0000-4000-8000-000000000020',
      backupProxyUpstreamIds: ['00000000-0000-4000-8000-000000000021'],
      proxyResourceRoutes: [],
      revision: 3,
      billingStatus: 'active',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    };

    const runtime = toRuntimeBrowserProfile(cloud, '/tmp/ws/p1');
    expect(runtime.id).toBe(cloud.id);
    expect(runtime.storage.userDataDir).toBe('/tmp/ws/p1');
    expect(runtime.proxyUpstreamIds).toEqual(cloud.proxyUpstreamIds);
    expect(runtime.proxyUpstreamId).toBe('00000000-0000-4000-8000-000000000012');
    expect(runtime.backupProxyUpstreamId).toBe('00000000-0000-4000-8000-000000000021');
    expect(runtime.workspaceId).toBe(cloud.ownerId);
  });
});
