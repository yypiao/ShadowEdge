import { isIP } from 'node:net';
import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { createTunnelConnector, httpGetOverSocket, type TunnelTarget, type UpstreamHop } from './tunnel.js';
import { inspectIpBlacklist } from './risk.js';

/**
 * 代理健康检查真实化（T3）：经代理隧道拉取出口 IP 与地理/风险画像。
 * 多端点回退 + 竞速对冲：
 * - 首选地理端点（ip-api.com）超过 hedgeDelayMs 未返回或失败时，立即并发启动 HTTPS 地理回退（ipwho.is）；
 * - 仅统计最终成功那一次请求的往返耗时，不把失败重试或 DNSBL 风险查询计入延迟。
 */

const DEFAULT_PROBE_TIMEOUT_MS = 6000;
const DEFAULT_RISK_TIMEOUT_MS = 2000;
const DEFAULT_HEDGE_DELAY_MS = 1500;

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
  /** 首选地理端点超过该时长仍未响应时，并发拉起备用地理端点竞速（默认 1500ms）。 */
  hedgeDelayMs?: number;
  /** 测试注入点：替换隧道请求实现，单测用。 */
  fetchJson?: (
    credential: ProxyCredential,
    password: string | undefined,
    target: Endpoint,
    signal?: AbortSignal,
  ) => Promise<{ status: number; body: string }>;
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

const GEO_ENDPOINTS: Endpoint[] = [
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
    // HTTPS 地理回退：ip-api 免费版被部分出口拦截或限流时，不能退化成“有 IP 无地区”。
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
];

const FALLBACK_ENDPOINTS: Endpoint[] = [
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
    parse: (body) => {
      const ip = body.trim();
      return isIP(ip) !== 0 ? { exitIp: ip } : {};
    },
  },
];

const LATENCY_ENDPOINT: Endpoint = {
  host: 'www.gstatic.com',
  port: 443,
  tls: true,
  path: '/generate_204',
  parse: () => ({}),
};

interface ProbeAttemptResult {
  latencyMs: number;
  parsed: ReturnType<Endpoint['parse']>;
}

interface TierFailure {
  errors: string[];
  fatal: boolean;
}

/** 代理服务器本身建连失败或鉴权失败时，换其他目标探测端点毫无意义，直接快速失败。 */
function isFatalProxyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|代理连接 超时|SOCKS5 认证失败|HTTP 代理认证失败|代理要求用户名密码认证|SOCKS5 无可用认证方式|SOCKS5 握手失败/.test(msg);
}

async function defaultFetchJson(
  endpoint: Endpoint,
  timeoutMs: number,
  connector: ReturnType<typeof createTunnelConnector>,
  signal?: AbortSignal,
): Promise<{ status: number; body: string }> {
  if (signal?.aborted) throw new Error('探测已取消');
  const target: TunnelTarget = { host: endpoint.host, port: endpoint.port };
  const socket = await connector(target);
  if (signal?.aborted) {
    socket.destroy();
    throw new Error('探测已取消');
  }
  return httpGetOverSocket(socket, { ...target, tls: endpoint.tls }, endpoint.path, {}, timeoutMs, signal);
}

/**
 * 在同一层级的多个探测端点间执行竞速（可选对冲延迟 hedgeDelayMs）：
 * - hedgeDelayMs > 0 时先发首选端点，超时未回或立即失败时才拉起备用端点；
 * - 任一端点成功即取消其余仍在途的套接字，并只返回获胜那一次请求的 latencyMs。
 */
async function raceTierEndpoints(
  endpoints: readonly Endpoint[],
  hedgeDelayMs: number,
  runAttempt: (endpoint: Endpoint, signal: AbortSignal) => Promise<ProbeAttemptResult>,
): Promise<{ ok: true; value: ProbeAttemptResult } | { ok: false; failure: TierFailure }> {
  const controllers = endpoints.map(() => new AbortController());
  const errors: string[] = [];
  let fatal = false;
  let settled = false;
  let startedCount = 0;
  let finishedCount = 0;
  let hedgeTimer: NodeJS.Timeout | undefined;

  const cancelOthers = (winnerIndex?: number) => {
    if (hedgeTimer) {
      clearTimeout(hedgeTimer);
      hedgeTimer = undefined;
    }
    controllers.forEach((ctrl, idx) => {
      if (idx !== winnerIndex && !ctrl.signal.aborted) ctrl.abort();
    });
  };

  return new Promise((resolve) => {
    const finishFailureIfDone = () => {
      if (settled) return;
      if (fatal || (startedCount === endpoints.length && finishedCount === endpoints.length)) {
        settled = true;
        cancelOthers();
        resolve({ ok: false, failure: { errors, fatal } });
      }
    };

    const launchAt = (index: number) => {
      if (settled || index >= endpoints.length) return;
      const endpoint = endpoints[index]!;
      const controller = controllers[index]!;
      startedCount += 1;
      void runAttempt(endpoint, controller.signal).then(
        (result) => {
          if (settled) return;
          settled = true;
          cancelOthers(index);
          resolve({ ok: true, value: result });
        },
        (error: unknown) => {
          finishedCount += 1;
          if (settled) return;
          errors.push(`${endpoint.host}: ${error instanceof Error ? error.message : String(error)}`);
          if (isFatalProxyError(error)) {
            fatal = true;
            finishFailureIfDone();
            return;
          }
          // 首选端点失败时不等 hedgeDelayMs，立刻拉起同层剩余端点。
          if (startedCount < endpoints.length) {
            if (hedgeTimer) {
              clearTimeout(hedgeTimer);
              hedgeTimer = undefined;
            }
            for (let next = startedCount; next < endpoints.length; next += 1) {
              launchAt(next);
            }
            return;
          }
          finishFailureIfDone();
        },
      );
    };

    if (hedgeDelayMs <= 0 || endpoints.length <= 1) {
      for (let i = 0; i < endpoints.length; i += 1) {
        launchAt(i);
      }
    } else {
      launchAt(0);
      hedgeTimer = setTimeout(() => {
        hedgeTimer = undefined;
        for (let next = startedCount; next < endpoints.length; next += 1) {
          launchAt(next);
        }
      }, hedgeDelayMs);
      hedgeTimer.unref();
    }
  });
}

export async function checkProxyHealth(
  credential: ProxyCredential,
  password?: string,
  options: HealthCheckOptions = {},
): Promise<ProxyHealth> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const riskTimeoutMs = options.riskTimeoutMs ?? DEFAULT_RISK_TIMEOUT_MS;
  const hedgeDelayMs = options.hedgeDelayMs ?? DEFAULT_HEDGE_DELAY_MS;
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
  const fetcher = options.fetchJson
    ? (ep: Endpoint, signal?: AbortSignal) => options.fetchJson!(credential, password, ep, signal)
    : (ep: Endpoint, signal?: AbortSignal) => defaultFetchJson(ep, timeoutMs, connector, signal);

  const runAttempt = async (endpoint: Endpoint, signal: AbortSignal): Promise<ProbeAttemptResult> => {
    const attemptStarted = Date.now();
    const { status, body } = await fetcher(endpoint, signal);
    const latencyMs = Math.max(1, Date.now() - attemptStarted);
    if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
    if (latencyOnly) return { latencyMs, parsed: {} };
    const parsed = endpoint.parse(body);
    if (!parsed.exitIp) throw new Error('响应中无出口 IP');
    return { latencyMs, parsed };
  };

  if (latencyOnly) {
    try {
      const winner = await runAttempt(LATENCY_ENDPOINT, new AbortController().signal);
      return {
        proxyId: credential.id,
        checkedAt: new Date().toISOString(),
        reachable: true,
        latencyMs: winner.latencyMs,
      };
    } catch (error) {
      errors.push(`${LATENCY_ENDPOINT.host}: ${error instanceof Error ? error.message : String(error)}`);
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', `代理 ${credential.host}:${credential.port} 全部探测端点失败`, {
        retryable: true,
        details: { attempts: errors },
      });
    }
  }

  let winner: ProbeAttemptResult | undefined;
  const geoResult = await raceTierEndpoints(GEO_ENDPOINTS, hedgeDelayMs, runAttempt);
  if (geoResult.ok) {
    winner = geoResult.value;
  } else {
    errors.push(...geoResult.failure.errors);
    if (!geoResult.failure.fatal) {
      const fallbackResult = await raceTierEndpoints(FALLBACK_ENDPOINTS, 0, runAttempt);
      if (fallbackResult.ok) {
        winner = fallbackResult.value;
      } else {
        errors.push(...fallbackResult.failure.errors);
      }
    }
  }

  if (!winner || !winner.parsed.exitIp) {
    throw new ShadowEdgeError('E_PROXY_UNREACHABLE', `代理 ${credential.host}:${credential.port} 全部探测端点失败`, {
      retryable: true,
      details: { attempts: errors },
    });
  }

  const exitIp = winner.parsed.exitIp;
  const inspect = options.riskInspector ?? ((ip: string) =>
    inspectIpBlacklist(ip, { timeoutMs: riskTimeoutMs }));
  const sources = await inspect(exitIp).catch((): NonNullable<ProxyHealth['risk']>['sources'] => [
    { id: 'spamhaus-zen', status: 'unknown', detail: '风险检测不可用' },
    { id: 'spamcop', status: 'unknown', detail: '风险检测不可用' },
  ]);
  const blacklistStatus = sources.some((source) => source.status === 'listed')
    ? 'listed'
    : sources.every((source) => source.status === 'clear') ? 'clear' : 'unknown';
  const classification = winner.parsed.classification;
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
    latencyMs: winner.latencyMs,
    exitIp,
    geo: winner.parsed.geo,
    risk: {
      status: riskStatus,
      score,
      isDatacenter: classification?.isDatacenter,
      isProxy: classification?.isProxy,
      blacklistStatus,
      sources,
    },
  };
}
