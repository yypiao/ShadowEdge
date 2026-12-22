import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { createTunnelConnector, httpGetOverSocket, type TunnelTarget, type UpstreamHop } from './tunnel.js';
import { inspectIpBlacklist } from './risk.js';

/**
 * 代理健康检查真实化（T3）：经代理隧道拉取出口 IP 与地理/风险画像。
 * 多端点回退——T3 实测发现不同出口对部分目标有拦截或超时，单端点不可靠。
 */

export interface HealthCheckOptions {
  timeoutMs?: number;
  /** 只验证代理隧道与一次 HTTP 响应，不查询出口 IP、地理和黑名单。 */
  latencyOnly?: boolean;
  /** 显式固定第一跳上游，用于历史双跳链路。 */
  upstream?: UpstreamHop;
  /** 完整前置链，按入口 → 出口前一跳排序。 */
  upstreams?: UpstreamHop[];
  /** 仅在直连代理 TCP 建连失败时使用的自动本地链路。 */
  fallbackUpstream?: UpstreamHop;
  /** 测试注入点：替换隧道请求实现，单测用。 */
  fetchJson?: (credential: ProxyCredential, password: string | undefined, target: Endpoint) => Promise<{ status: number; body: string }>;
  /** 测试注入风险来源；生产逐个查询 DNSBL，失败来源只标记 unknown。 */
  riskInspector?: (exitIp: string) => Promise<NonNullable<ProxyHealth['risk']>['sources']>;
  riskTimeoutMs?: number;
}

interface Endpoint {
  host: string;
  port: number;
  tls: boolean;
  path: string;
  parse: (body: string) => Partial<Pick<ProxyHealth, 'exitIp' | 'geo'>> & {
    classification?: { isDatacenter: boolean; isProxy: boolean };
  };
}

interface IpApiGeo {
  status: string;
  country?: string;
  countryCode?: string;
  regionName?: string;
  city?: string;
  timezone?: string;
  as?: string;
  proxy?: boolean;
  hosting?: boolean;
  query?: string;
  lat?: number;
  lon?: number;
}

interface IpWhoGeo {
  success?: boolean;
  ip?: string;
  country?: string;
  country_code?: string;
  region?: string;
  city?: string;
  timezone?: { id?: string };
  connection?: { asn?: number; org?: string };
  latitude?: number;
  longitude?: number;
}

const ENDPOINTS: Endpoint[] = [
  {
    // 地理 + 风险画像一体（免费版仅 http）
    host: 'ip-api.com',
    port: 80,
    tls: false,
    path: '/json/?fields=status,country,countryCode,regionName,city,timezone,as,proxy,hosting,query,lat,lon',
    parse: (body) => {
      const data = JSON.parse(body) as IpApiGeo;
      if (data.status !== 'success') return {};
      return {
        exitIp: data.query,
        geo: {
          country: data.country ?? '',
          countryCode: data.countryCode,
          region: data.regionName,
          city: data.city,
          timezone: data.timezone,
          asn: data.as,
          latitude: data.lat,
          longitude: data.lon,
        },
        classification: {
          isDatacenter: data.hosting ?? false,
          isProxy: data.proxy ?? false,
        },
      };
    },
  },
  {
    // HTTPS 地理回退：ip-api 免费版被部分出口拦截时，不能退化成“有 IP 无地区”。
    host: 'ipwho.is',
    port: 443,
    tls: true,
    path: '/',
    parse: (body) => {
      const data = JSON.parse(body) as IpWhoGeo;
      if (data.success !== true) return {};
      return {
        exitIp: data.ip,
        geo: {
          country: data.country ?? '',
          countryCode: data.country_code,
          region: data.region,
          city: data.city,
          timezone: data.timezone?.id,
          asn: data.connection?.asn ? `AS${data.connection.asn} ${data.connection.org ?? ''}`.trim() : undefined,
          latitude: data.latitude,
          longitude: data.longitude,
        },
      };
    },
  },
  {
    host: 'httpbin.org',
    port: 443,
    tls: true,
    path: '/ip',
    parse: (body) => {
      const data = JSON.parse(body) as { origin?: string };
      return { exitIp: data.origin?.split(',')[0]?.trim() };
    },
  },
  {
    host: 'api.ip.sb',
    port: 443,
    tls: true,
    path: '/ip',
    parse: (body) => ({ exitIp: body.trim() }),
  },
];

const LATENCY_ENDPOINT: Endpoint = {
  host: 'www.gstatic.com',
  port: 443,
  tls: true,
  path: '/generate_204',
  parse: () => ({}),
};

async function defaultFetchJson(
  endpoint: Endpoint,
  timeoutMs: number,
  connector: ReturnType<typeof createTunnelConnector>,
): Promise<{ status: number; body: string }> {
  const target: TunnelTarget = { host: endpoint.host, port: endpoint.port };
  const socket = await connector(target);
  return httpGetOverSocket(socket, { ...target, tls: endpoint.tls }, endpoint.path, {}, timeoutMs);
}

export async function checkProxyHealth(
  credential: ProxyCredential,
  password?: string,
  options: HealthCheckOptions = {},
): Promise<ProxyHealth> {
  const timeoutMs = options.timeoutMs ?? 12000;
  const started = Date.now();
  const errors: string[] = [];
  const protocol: 'http' | 'socks5' = credential.protocol === 'socks5' ? 'socks5' : 'http';
  const connector = createTunnelConnector({
    host: credential.host, port: credential.port, protocol, username: credential.username, password,
  }, {
    timeoutMs,
    upstream: options.upstream,
    upstreams: options.upstreams,
    fallbackUpstream: options.fallbackUpstream,
  });
  const latencyOnly = options.latencyOnly ?? false;
  const endpoints = latencyOnly ? [LATENCY_ENDPOINT] : ENDPOINTS;

  for (const endpoint of endpoints) {
    // 完整检测在住宅代理晚高峰允许一次重试；延迟检测只测一次，避免等待过久。
    for (let attempt = 0; attempt < (latencyOnly ? 1 : 2); attempt++) {
      try {
        const fetcher = options.fetchJson
          ? (ep: Endpoint) => options.fetchJson!(credential, password, ep)
        : (ep: Endpoint) => defaultFetchJson(ep, timeoutMs, connector);
        const { status, body } = await fetcher(endpoint);
        if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
        if (latencyOnly) {
          return {
            proxyId: credential.id,
            checkedAt: new Date().toISOString(),
            reachable: true,
            latencyMs: Date.now() - started,
          };
        }
        const parsed = endpoint.parse(body);
        if (!parsed.exitIp) throw new Error('响应中无出口 IP');
        const exitIp = parsed.exitIp;
        const inspect = options.riskInspector ?? ((ip: string) =>
          inspectIpBlacklist(ip, { timeoutMs: options.riskTimeoutMs }));
        const sources = await inspect(exitIp).catch((): NonNullable<ProxyHealth['risk']>['sources'] => [
          { id: 'spamhaus-zen', status: 'unknown', detail: '风险检测不可用' },
          { id: 'spamcop', status: 'unknown', detail: '风险检测不可用' },
        ]);
        const blacklistStatus = sources.some((source) => source.status === 'listed')
          ? 'listed'
          : sources.every((source) => source.status === 'clear') ? 'clear' : 'unknown';
        const classification = parsed.classification;
        const riskStatus = blacklistStatus === 'listed' || classification?.isDatacenter
          ? 'high'
          : classification?.isProxy ? 'caution'
            : !classification || blacklistStatus === 'unknown' ? 'unknown' : 'clear';
        const score = blacklistStatus === 'listed' ? 0.95
          : classification?.isDatacenter ? 0.7
            : classification?.isProxy ? 0.4 : riskStatus === 'clear' ? 0.05 : undefined;
        return {
          proxyId: credential.id,
          checkedAt: new Date().toISOString(),
          reachable: true,
          latencyMs: Date.now() - started,
          exitIp,
          geo: parsed.geo,
          risk: {
            status: riskStatus,
            score,
            isDatacenter: classification?.isDatacenter,
            isProxy: classification?.isProxy,
            blacklistStatus,
            sources,
          },
        };
      } catch (error) {
        errors.push(`${endpoint.host}#${attempt + 1}: ${(error as Error).message}`);
      }
    }
  }

  throw new ShadowEdgeError('E_PROXY_UNREACHABLE', `代理 ${credential.host}:${credential.port} 全部探测端点失败`, {
    retryable: true,
    details: { attempts: errors },
  });
}
