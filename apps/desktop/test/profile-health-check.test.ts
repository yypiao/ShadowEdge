import { describe, expect, it, vi } from 'vitest';
import type { CloudProfileHealthCheckBundle, ProxyHealth, ResolvedLaunchProxy } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { runProfileHealthCheck } from '../src/main/services/profile-health-check.js';

function makeProxy(id: string, label: string, port: number): ResolvedLaunchProxy {
  return {
    id,
    label,
    protocol: 'socks5',
    host: '127.0.0.1',
    port,
    provider: 'manual',
    source: 'byo',
  };
}

function makeBundle(overrides?: Partial<CloudProfileHealthCheckBundle>): CloudProfileHealthCheckBundle {
  const fp = generateFingerprint({ seed: 'audit-ok' });
  const primary = makeProxy('p-primary', 'US-L1', 10001);
  const upstream = makeProxy('p-up-1', 'HK-Relay', 10002);
  const backup = makeProxy('p-backup', 'US-L2', 10003);
  return {
    profile: {
      id: 'prof-1',
      ownerType: 'personal',
      ownerId: 'owner-1',
      name: 'US-Shop-01',
      tags: [],
      favorite: false,
      kernel: 'chromium',
      kernelVersion: '134.0.0.0',
      fingerprint: fp,
      startupUrls: [],
      proxyId: primary.id,
      proxyUpstreamIds: [upstream.id],
      backupProxyId: backup.id,
      backupProxyUpstreamIds: [],
      proxyFailover: { enabled: true },
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    resolvedProxies: {
      [primary.id]: primary,
      [upstream.id]: upstream,
      [backup.id]: backup,
    },
    ...overrides,
  };
}

function okHealth(proxyId: string, exitIp: string, timezone = 'America/New_York', latencyMs = 120): ProxyHealth {
  return {
    proxyId,
    checkedAt: '2026-01-01T00:00:01.000Z',
    reachable: true,
    latencyMs,
    exitIp,
    geo: { country: 'United States', countryCode: 'US', timezone },
  };
}

describe('runProfileHealthCheck', () => {
  it('passes healthy multi-hop L1 + L2 with aligned timezone and fingerprint', async () => {
    const bundle = makeBundle();
    const tz = bundle.profile.fingerprint.timezone;
    const checkedCallback = vi.fn();
    const probeProxy = vi.fn(async (cred, _pw, opts) => {
      if (cred.id === 'p-primary') {
        expect(opts?.upstreams).toHaveLength(1);
        expect(opts?.upstreams?.[0]?.host).toBe('127.0.0.1');
        expect(opts?.upstreams?.[0]?.port).toBe(10002);
        return okHealth(cred.id, '203.0.113.10', tz, 118);
      }
      return okHealth(cred.id, '203.0.113.20', tz, 180);
    });

    const report = await runProfileHealthCheck(bundle, {
      ownerId: 'owner-1',
      probeProxy,
      onProxyChecked: checkedCallback,
    });

    expect(report.status).toBe('healthy');
    expect(report.directMode).toBe(false);
    expect(report.geoAlignment.status).toBe('aligned');
    expect(report.fingerprintAudit.consistent).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.primary?.exitIp).toBe('203.0.113.10');
    expect(report.backup?.exitIp).toBe('203.0.113.20');
    expect(checkedCallback).toHaveBeenCalledTimes(2);
  });

  it('marks degraded when L1 fails (with failing upstream diagnosis) but L2 failover is reachable', async () => {
    const bundle = makeBundle();
    const probeProxy = vi.fn(async (cred) => {
      if (cred.id === 'p-primary') {
        return {
          proxyId: cred.id,
          checkedAt: '2026-01-01T00:00:01.000Z',
          reachable: false,
          error: 'tunnel timeout',
        };
      }
      if (cred.id === 'p-up-1') {
        return {
          proxyId: cred.id,
          checkedAt: '2026-01-01T00:00:01.000Z',
          reachable: false,
          error: 'ECONNREFUSED',
        };
      }
      return okHealth(cred.id, '203.0.113.20', bundle.profile.fingerprint.timezone, 195);
    });

    const report = await runProfileHealthCheck(bundle, { ownerId: 'owner-1', probeProxy });

    expect(report.status).toBe('degraded');
    expect(report.primaryUpstreams).toHaveLength(1);
    expect(report.primaryUpstreams?.[0]?.reachable).toBe(false);
    expect(report.issues.some((i) => i.code === 'W_PRIMARY_FAILOVER_READY' && i.message.includes('HK-Relay'))).toBe(true);
  });

  it('marks unhealthy when exit timezone mismatches fingerprint timezone', async () => {
    const bundle = makeBundle();
    const mismatchTz = bundle.profile.fingerprint.timezone === 'Europe/Berlin' ? 'Asia/Tokyo' : 'Europe/Berlin';
    const probeProxy = vi.fn(async (cred) => okHealth(cred.id, '198.51.100.5', mismatchTz, 95));

    const report = await runProfileHealthCheck(bundle, { ownerId: 'owner-1', probeProxy });

    expect(report.status).toBe('unhealthy');
    expect(report.geoAlignment.status).toBe('mismatch');
    expect(report.issues.some((i) => i.code === 'E_PROXY_GEO_MISMATCH')).toBe(true);
  });

  it('marks unhealthy when fingerprint audit fails', async () => {
    const bundle = makeBundle();
    bundle.profile.fingerprint = { ...bundle.profile.fingerprint, userAgent: 'tampered-ua' };
    const probeProxy = vi.fn(async (cred) => okHealth(cred.id, '203.0.113.10', bundle.profile.fingerprint.timezone));

    const report = await runProfileHealthCheck(bundle, { ownerId: 'owner-1', probeProxy });

    expect(report.status).toBe('unhealthy');
    expect(report.fingerprintAudit.consistent).toBe(false);
    expect(report.issues.some((i) => i.code === 'E_FINGERPRINT_INCONSISTENT')).toBe(true);
  });

  it('marks degraded on direct mode without proxy', async () => {
    const bundle = makeBundle();
    bundle.profile.proxyId = undefined;
    bundle.profile.proxyUpstreamIds = [];
    bundle.profile.backupProxyId = undefined;

    const report = await runProfileHealthCheck(bundle, { ownerId: 'owner-1' });

    expect(report.status).toBe('degraded');
    expect(report.directMode).toBe(true);
    expect(report.geoAlignment.status).toBe('skipped');
    expect(report.issues.some((i) => i.code === 'W_PROXY_DIRECT')).toBe(true);
  });

  it('surfaces expired/missing proxy errors from bundle cleanly', async () => {
    const bundle = makeBundle({
      proxyErrors: { 'p-backup': '代理设备「US-L2」已到期，请续费或更换线路' },
    });
    delete bundle.resolvedProxies['p-backup'];
    const probeProxy = vi.fn(async (cred) => okHealth(cred.id, '203.0.113.10', bundle.profile.fingerprint.timezone));

    const report = await runProfileHealthCheck(bundle, { ownerId: 'owner-1', probeProxy });

    expect(report.status).toBe('degraded');
    expect(report.backup?.reachable).toBe(false);
    expect(report.backup?.error).toContain('已到期');
  });

  it('resolves dynamic clash-verge endpoints and always releases leases after probing', async () => {
    const bundle = makeBundle();
    bundle.resolvedProxies['p-primary'] = {
      ...bundle.resolvedProxies['p-primary']!,
      provider: 'clash-verge',
      externalRef: 'HK-Clash-01',
      clashNodeConfig: JSON.stringify({ name: 'HK-Clash-01', type: 'ss', server: '1.2.3.4', port: 443 }),
      port: 0,
    };
    const releasePrimary = vi.fn(async () => undefined);
    const resolveEndpoint = vi.fn(async (px) => {
      if (px.id === 'p-primary') {
        return {
          proxy: { ...px, protocol: 'http' as const, host: '127.0.0.1', port: 54321 },
          release: releasePrimary,
        };
      }
      return { proxy: px };
    });
    const probeProxy = vi.fn(async (cred) => {
      if (cred.id === 'p-primary') {
        expect(cred.host).toBe('127.0.0.1');
        expect(cred.port).toBe(54321);
      }
      return okHealth(cred.id, '203.0.113.99', bundle.profile.fingerprint.timezone, 88);
    });

    const report = await runProfileHealthCheck(bundle, {
      ownerId: 'owner-1',
      resolveEndpoint,
      probeProxy,
    });

    expect(report.status).toBe('healthy');
    expect(releasePrimary).toHaveBeenCalledTimes(1);
  });
});
