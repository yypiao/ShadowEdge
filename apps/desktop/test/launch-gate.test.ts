import { describe, expect, it } from 'vitest';
import type { BrowserProfile, ProxyHealth } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { runLaunchGate } from '../src/main/services/launch-gate.js';

function makeProfile(timezone?: string): BrowserProfile {
  const now = new Date().toISOString();
  const fingerprint = generateFingerprint({ seed: 'gate-test' });
  if (timezone) fingerprint.timezone = timezone;
  return {
    id: 'p1', orgId: 'local', name: 'gate-env', kernel: 'chromium-patched',
    fingerprint, proxyId: 'px1', ownerId: 'local-user', sharedWith: [],
    storage: { userDataDir: 'profiles/p1', remoteRevision: 0, syncMode: 'auto' },
    startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
  };
}

const healthyCn: ProxyHealth = {
  proxyId: 'px1', checkedAt: new Date().toISOString(), reachable: true, latencyMs: 100,
  exitIp: '42.202.173.92', geo: { country: 'China', timezone: 'Asia/Shanghai' },
};

describe('启动前闸门（T4）', () => {
  it('指纹一致 + 代理可达 + 地理对齐 → 放行', async () => {
    const profile = makeProfile();
    await expect(
      runLaunchGate(
        { profile },
        { checkProxy: async () => ({ ...healthyCn, geo: { country: 'US', timezone: profile.fingerprint.timezone } }) },
      ),
    ).resolves.toBeUndefined();
  });

  it('代理不可达 → E_PROXY_UNREACHABLE', async () => {
    await expect(
      runLaunchGate({ profile: makeProfile() }, {
        checkProxy: async () => {
          throw new Error('全部端点失败');
        },
      }),
    ).rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE' });
  });

  it('主代理故障时验证备用后允许灾备启动，不因备用国家不同改写主画像', async () => {
    const checked: string[] = [];
    const profile = {
      ...makeProfile('Asia/Shanghai'), backupProxyId: 'backup', proxyFailover: { enabled: true },
    };
    await expect(runLaunchGate({ profile }, {
      checkProxy: async (proxyId) => {
        checked.push(proxyId);
        if (proxyId === 'px1') throw new Error('primary unavailable');
        return {
          ...healthyCn, proxyId, exitIp: '203.0.113.8',
          geo: { country: 'US', timezone: 'America/Los_Angeles' },
        };
      },
    })).resolves.toBeUndefined();
    expect(checked).toEqual(['px1', 'backup']);
    expect(profile.fingerprint.timezone).toBe('Asia/Shanghai');
  });

  it('主备均失败或灾备停用时仍拒绝启动', async () => {
    const profile = {
      ...makeProfile(), backupProxyId: 'backup', proxyFailover: { enabled: true },
    };
    await expect(runLaunchGate({ profile }, {
      checkProxy: async () => { throw new Error('unavailable'); },
    })).rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE' });
    await expect(runLaunchGate({
      profile: { ...profile, proxyFailover: { enabled: false } },
    }, {
      checkProxy: async () => { throw new Error('primary unavailable'); },
    })).rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE' });
  });

  it('出口时区与指纹时区矛盾 → E_PROXY_GEO_MISMATCH（含修正建议）', async () => {
    const profile = makeProfile('America/Los_Angeles');
    await expect(
      runLaunchGate({ profile }, { checkProxy: async () => healthyCn }),
    ).rejects.toMatchObject({
      code: 'E_PROXY_GEO_MISMATCH',
      details: { exitTimezone: 'Asia/Shanghai', fingerprintTimezone: 'America/Los_Angeles' },
    });
  });

  it('指纹坐标与代理出口过远 → E_PROXY_GEO_MISMATCH', async () => {
    const profile = makeProfile('America/New_York');
    profile.fingerprint.geolocation = { latitude: 40.7128, longitude: -74.006, accuracy: 50 };
    const miamiExit: ProxyHealth = {
      ...healthyCn,
      geo: {
        country: 'United States', countryCode: 'US', timezone: 'America/New_York',
        latitude: 25.7617, longitude: -80.1918,
      },
    };
    await expect(runLaunchGate({ profile }, { checkProxy: async () => miamiExit }))
      .rejects.toMatchObject({
        code: 'E_PROXY_GEO_MISMATCH',
        details: {
          fingerprintGeolocation: { latitude: 40.7128, longitude: -74.006, accuracy: 50 },
          exitGeolocation: { latitude: 25.7617, longitude: -80.1918 },
          maxDistanceKm: 1000,
        },
      });
  });

  it('同一时区不同城市且距离在容差内 → 放行', async () => {
    const profile = makeProfile('Europe/Berlin');
    profile.fingerprint.geolocation = { latitude: 52.52, longitude: 13.405, accuracy: 50 };
    const frankfurtExit: ProxyHealth = {
      ...healthyCn,
      geo: {
        country: 'Germany', countryCode: 'DE', timezone: 'Europe/Berlin',
        latitude: 50.1109, longitude: 8.6821,
      },
    };
    await expect(runLaunchGate({ profile }, { checkProxy: async () => frankfurtExit })).resolves.toBeUndefined();
  });

  it('TikTok 允许已知国内主代理与匹配地区备用代理，其他平台不放宽', async () => {
    const profile: BrowserProfile = {
      ...makeProfile('Asia/Shanghai'),
      platformTag: 'tiktok', platformSiteId: 'tiktok-uk', backupProxyId: 'backup-uk',
      proxyFailover: { enabled: true }, startupUrls: ['https://www.tiktok.com/?region=GB'],
    };
    const checked: string[] = [];
    await expect(runLaunchGate({ profile }, {
      checkProxy: async (proxyId) => {
        checked.push(proxyId);
        return proxyId === 'px1'
          ? { ...healthyCn, geo: { country: 'China', countryCode: 'CN', timezone: 'Asia/Shanghai' } }
          : { ...healthyCn, proxyId, geo: { country: 'United Kingdom', countryCode: 'GB', timezone: 'Europe/London' } };
      },
    })).resolves.toBeUndefined();
    expect(checked).toEqual(['px1', 'backup-uk']);

    await expect(runLaunchGate({
      profile: { ...profile, platformTag: 'amazon', platformSiteId: 'amazon-us' },
    }, {
      checkProxy: async (proxyId) => proxyId === 'px1'
        ? { ...healthyCn, geo: { country: 'China', countryCode: 'CN', timezone: 'Asia/Shanghai' } }
        : { ...healthyCn, proxyId, geo: { country: 'United States', countryCode: 'US', timezone: 'America/New_York' } },
    })).rejects.toMatchObject({ code: 'E_PROXY_GEO_MISMATCH' });

    await expect(runLaunchGate({ profile }, {
      checkProxy: async () => healthyCn,
    })).rejects.toMatchObject({ code: 'E_PROXY_GEO_MISMATCH' });
  });

  it('ignoreProxyCheck 跳过代理两项检查，但指纹检查仍执行', async () => {
    let called = false;
    await expect(
      runLaunchGate({ profile: makeProfile(), ignoreProxyCheck: true }, {
        checkProxy: async () => {
          called = true;
          return healthyCn;
        },
      }),
    ).resolves.toBeUndefined();
    expect(called).toBe(false);
  });

  it('无代理绑定的环境直接放行代理检查', async () => {
    const profile = { ...makeProfile(), proxyId: undefined };
    await expect(runLaunchGate({ profile }, { checkProxy: async () => healthyCn })).resolves.toBeUndefined();
  });
});
