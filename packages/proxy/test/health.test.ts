import { describe, expect, it } from 'vitest';
import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { checkProxyHealth, type HealthCheckOptions } from '../src/health.js';

const cred: ProxyCredential = {
  id: 'px1',
  orgId: 'local',
  label: 't',
  protocol: 'socks5',
  host: '1.2.3.4',
  port: 1080,
  tags: [],
};
const clearSources: NonNullable<ProxyHealth['risk']>['sources'] = [
  { id: 'spamhaus-zen', status: 'clear' },
  { id: 'spamcop', status: 'clear' },
];
const riskInspector: HealthCheckOptions['riskInspector'] = async () => clearSources;

describe('代理健康检查', () => {
  it('首选端点成功时返回完整地理、风险画像和真实名单状态', async () => {
    const health = await checkProxyHealth(cred, 'pw', {
      riskInspector,
      fetchJson: async () => ({
        status: 200,
        body: JSON.stringify({
          status: 'success',
          country: 'China',
          regionName: 'Liaoning',
          city: 'Shenyang',
          timezone: 'Asia/Shanghai',
          as: 'AS4134 CHINANET',
          proxy: false,
          hosting: false,
          query: '42.202.173.92',
        }),
      }),
    });
    expect(health.reachable).toBe(true);
    expect(health.exitIp).toBe('42.202.173.92');
    expect(health.geo?.timezone).toBe('Asia/Shanghai');
    expect(health.risk).toMatchObject({
      status: 'clear',
      score: 0.05,
      isDatacenter: false,
      isProxy: false,
      blacklistStatus: 'clear',
    });
    expect(health.risk).not.toHaveProperty('blacklisted');
  });

  it('首选端点失败时回退备用端点，缺少分类数据不会冒充低风险', async () => {
    const hosts: string[] = [];
    const health = await checkProxyHealth(cred, undefined, {
      riskInspector,
      fetchJson: async (_c, _p, ep) => {
        hosts.push(ep.host);
        if (ep.host === 'ip-api.com' || ep.host === 'ipwho.is') throw new Error('超时');
        return { status: 200, body: JSON.stringify({ origin: '9.9.9.9' }) };
      },
    });
    expect(health.exitIp).toBe('9.9.9.9');
    expect(hosts.slice(0, 2)).toEqual(['ip-api.com', 'ipwho.is']);
    expect(hosts).toContain('httpbin.org');
    expect(health.risk).toMatchObject({ status: 'unknown', blacklistStatus: 'clear' });
    expect(health.risk?.score).toBeUndefined();
    expect(health.risk?.isDatacenter).toBeUndefined();
  });

  it('首选地理端点失败时使用 HTTPS 地理回退，不退化为缺少国家', async () => {
    const health = await checkProxyHealth(cred, 'pw', {
      riskInspector,
      fetchJson: async (_c, _p, ep) => {
        if (ep.host === 'ip-api.com') throw new Error('blocked');
        return {
          status: 200,
          body: JSON.stringify({
            success: true, ip: '86.53.64.158', country: 'United Kingdom', country_code: 'GB',
            timezone: { id: 'Europe/London' }, connection: { asn: 123, org: 'Example' },
          }),
        };
      },
    });
    expect(health).toMatchObject({
      reachable: true,
      exitIp: '86.53.64.158',
      geo: { countryCode: 'GB', timezone: 'Europe/London', asn: 'AS123 Example' },
    });
  });

  it('任一 DNSBL 命中即为高风险，不能被地理分类稀释', async () => {
    const health = await checkProxyHealth(cred, undefined, {
      riskInspector: async () => [
        { id: 'spamhaus-zen', status: 'clear' },
        { id: 'spamcop', status: 'listed' },
      ],
      fetchJson: async () => ({
        status: 200,
        body: JSON.stringify({
          status: 'success',
          query: '9.9.9.9',
          proxy: false,
          hosting: false,
        }),
      }),
    });
    expect(health.risk).toMatchObject({ status: 'high', score: 0.95, blacklistStatus: 'listed' });
  });

  it('部分风险来源失败时保留可达性并显式标记 unknown', async () => {
    const health = await checkProxyHealth(cred, undefined, {
      riskInspector: async () => {
        throw new Error('DNS unavailable');
      },
      fetchJson: async () => ({
        status: 200,
        body: JSON.stringify({
          status: 'success',
          query: '9.9.9.9',
          proxy: false,
          hosting: false,
        }),
      }),
    });
    expect(health.reachable).toBe(true);
    expect(health.risk?.status).toBe('unknown');
    expect(health.risk?.blacklistStatus).toBe('unknown');
    expect(health.risk?.score).toBeUndefined();
    expect(health.risk?.sources).toHaveLength(2);
  });

  it('全部端点失败时抛出 E_PROXY_UNREACHABLE（可重试）', async () => {
    await expect(
      checkProxyHealth(cred, undefined, {
        riskInspector,
        fetchJson: async () => {
          throw new Error('refused');
        },
      }),
    ).rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE', retryable: true });
  });

  it('延迟检测只请求一次测速地址，不查询出口 IP 与黑名单', async () => {
    let requests = 0;
    let riskChecks = 0;
    const health = await checkProxyHealth(cred, undefined, {
      latencyOnly: true,
      riskInspector: async () => {
        riskChecks += 1;
        return clearSources;
      },
      fetchJson: async (_c, _p, endpoint) => {
        requests += 1;
        expect(endpoint.host).toBe('www.gstatic.com');
        expect(endpoint.path).toBe('/generate_204');
        return { status: 204, body: '' };
      },
    });

    expect(requests).toBe(1);
    expect(riskChecks).toBe(0);
    expect(health).toMatchObject({ proxyId: 'px1', reachable: true });
    expect(health.latencyMs).toEqual(expect.any(Number));
    expect(health.exitIp).toBeUndefined();
    expect(health.geo).toBeUndefined();
    expect(health.risk).toBeUndefined();
  });

  it('latencyMs 只统计成功请求的往返耗时，不包含前置失败端点和 DNSBL 查询耗时', async () => {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const health = await checkProxyHealth(cred, undefined, {
      hedgeDelayMs: 500,
      riskInspector: async () => {
        await sleep(120);
        return clearSources;
      },
      fetchJson: async (_c, _p, ep) => {
        if (ep.host === 'ip-api.com') {
          await sleep(100);
          throw new Error('rate limited');
        }
        await sleep(20);
        return {
          status: 200,
          body: JSON.stringify({
            success: true,
            ip: '111.172.253.224',
            country: 'China',
            country_code: 'CN',
            city: 'Shizishan',
            timezone: { id: 'Asia/Shanghai' },
          }),
        };
      },
    });

    expect(health.reachable).toBe(true);
    expect(health.exitIp).toBe('111.172.253.224');
    // 前置失败 100ms + DNSBL 120ms = 220ms，不应被算进实际 20ms 的成功请求延迟里
    expect(health.latencyMs).toBeLessThan(90);
  });

  it('首选地理端点卡顿时按 hedgeDelayMs 并发竞速备用地理端点，并取消慢请求', async () => {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    let primaryAborted = false;
    const health = await checkProxyHealth(cred, undefined, {
      hedgeDelayMs: 30,
      riskInspector,
      fetchJson: async (_c, _p, ep, signal) => {
        if (ep.host === 'ip-api.com') {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 400);
            signal?.addEventListener('abort', () => {
              primaryAborted = true;
              clearTimeout(timer);
              reject(new Error('aborted'));
            }, { once: true });
          });
          return { status: 200, body: '{}' };
        }
        await sleep(15);
        return {
          status: 200,
          body: JSON.stringify({
            success: true,
            ip: '115.238.144.149',
            country: 'China',
            country_code: 'CN',
            city: 'Ningbo',
            timezone: { id: 'Asia/Shanghai' },
          }),
        };
      },
    });

    expect(health.exitIp).toBe('115.238.144.149');
    expect(primaryAborted).toBe(true);
    expect(health.latencyMs).toBeLessThan(80);
  });

  it('代理本身鉴权或建连致命失败时立即中止，不重复探测其余端点', async () => {
    let calls = 0;
    await expect(
      checkProxyHealth(cred, undefined, {
        riskInspector,
        fetchJson: async () => {
          calls += 1;
          throw new Error('SOCKS5 认证失败：用户名或密码错误');
        },
      }),
    ).rejects.toMatchObject({ code: 'E_PROXY_UNREACHABLE', retryable: true });
    expect(calls).toBe(1);
  });
});
