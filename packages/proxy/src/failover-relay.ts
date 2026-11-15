import type { Socket } from 'node:net';
import { domainToASCII } from 'node:url';
import { ShadowEdgeError } from '@shadowedge/core';
import type { ProfileProxyStatus, ProxyRouteReason, ProxyRouteState, Uuid } from '@shadowedge/core';
import { probeConnection } from './connection-preflight.js';
import { startRelay, type RelayHandle, type RelayProxy } from './relay.js';
import { createTunnelConnector, type TunnelTarget, type UpstreamHop } from './tunnel.js';

interface FailoverRoute {
  proxy: RelayProxy;
  upstream?: UpstreamHop;
  fallbackUpstream?: UpstreamHop;
}

export interface FailoverRelayOptions {
  profileId: Uuid;
  primaryProxyId: Uuid;
  backupProxyId: Uuid;
  backup: FailoverRoute;
  upstream?: UpstreamHop;
  fallbackUpstream?: UpstreamHop;
  timeoutMs?: number;
  enabled?: boolean;
  onStatus?: (status: ProfileProxyStatus) => void;
}

export interface FailoverRelayHandle extends RelayHandle {
  getStatus(): ProfileProxyStatus;
  updateBackupExit(exitIp: string, checkedAt: string): void;
  updateBackupExitStatus(status: 'checking' | 'retry-scheduled'): void;
  /** 只清除路由决策；不关闭或重放任何既有连接。调用方必须先实时确认主链路健康。 */
  restorePrimary(): ProfileProxyStatus;
  /** 固定 OPTIONS 安全预检；仅允许该无正文请求在确认主链路失败后换路重试一次。 */
  preflightTarget(target: TunnelTarget, path: string): Promise<void>;
  /** 请求发起时的决策世代，供 CDP 失败事件过滤切回前的在途请求。 */
  getDecisionGeneration(): number;
  /** Chromium 已确认主路由传流失败；只影响后续新连接，不重放当前应用字节。 */
  reportPrimaryStreamFailure(target: TunnelTarget, generation?: number): void;
}

interface FailureClassification {
  reason: ProxyRouteReason;
  scope: 'host' | 'profile';
}

function classify(error: unknown): FailureClassification {
  const message = error instanceof Error ? error.message : String(error);
  if (/认证|407/.test(message)) {
    return { reason: 'PRIMARY_PROXY_AUTH_FAILED', scope: 'profile' };
  }
  if (/代理连接|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ECONNABORTED/.test(message)) {
    return { reason: 'PRIMARY_PROXY_CONNECT_FAILED', scope: 'profile' };
  }
  return {
    reason: /超时|ETIMEDOUT/.test(message) ? 'PRIMARY_TARGET_TIMEOUT' : 'PRIMARY_TARGET_CONNECT_FAILED',
    scope: 'host',
  };
}

function normalizedHost(host: string): string {
  const unbracketed = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return (domainToASCII(unbracketed) || unbracketed).toLowerCase();
}

/** 每环境独立的主备决策；建连与浏览器确认的传流失败均可换路，绝不重放应用字节。 */
export async function startFailoverRelay(
  primary: RelayProxy,
  options: FailoverRelayOptions,
): Promise<FailoverRelayHandle> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const enabled = options.enabled ?? true;
  const routes = new Map<string, ProxyRouteState>();
  const pending = new Map<string, Promise<void>>();
  let profileRoute: ProxyRouteState | undefined;
  let backupExit: { ip: string; checkedAt: string } | undefined;
  let backupExitStatus: ProfileProxyStatus['backupExitStatus'];
  let decisionGeneration = 0;

  const status = (): ProfileProxyStatus => {
    const hostRoutes = [...routes.values()];
    const backups = hostRoutes.filter((route) => route.active === 'backup').length;
    const active = profileRoute?.active === 'backup' ? 'backup'
      : profileRoute?.active === 'unavailable' ? 'unavailable'
        : backups > 0 ? 'partial-backup'
          : hostRoutes.length > 0 && hostRoutes.every((route) => route.active === 'unavailable')
            ? 'unavailable' : 'primary';
    return {
      profileId: options.profileId,
      active,
      primaryProxyId: options.primaryProxyId,
      backupProxyId: options.backupProxyId,
      backupExitStatus,
      switchedHostCount: profileRoute?.active === 'backup' ? 0 : backups,
      routes: [...(profileRoute ? [profileRoute] : []), ...hostRoutes]
        .sort((a, b) => b.changedAt.localeCompare(a.changedAt)),
    };
  };
  const emit = () => options.onStatus?.(status());
  const setRoute = (key: string, next: ProxyRouteState): void => {
    if (next.scope === 'profile') profileRoute = next;
    else {
      if (!routes.has(key) && routes.size >= 1024) {
        const oldest = routes.keys().next().value as string | undefined;
        if (oldest) routes.delete(oldest);
      }
      routes.set(key, next);
    }
    emit();
  };
  const routeFor = (key: string): ProxyRouteState | undefined => profileRoute ?? routes.get(key);
  const routeKey = (target: TunnelTarget): { key: string; host: string } => {
    const host = normalizedHost(target.host);
    const scheme = target.scheme ?? 'https';
    return { key: `${scheme}://${isIpv6Literal(host) ? `[${host}]` : host}:${target.port}`, host };
  };
  const connectors = {
    primary: createTunnelConnector({ ...primary }, {
      timeoutMs, upstream: options.upstream, fallbackUpstream: options.fallbackUpstream,
    }),
    backup: createTunnelConnector({ ...options.backup.proxy }, {
      timeoutMs, upstream: options.backup.upstream, fallbackUpstream: options.backup.fallbackUpstream,
    }),
  };
  const connect = (which: 'primary' | 'backup', target: TunnelTarget): Promise<Socket> =>
    connectors[which](target);

  const connectWithFailover = async (target: TunnelTarget): Promise<Socket> => {
    const { key, host } = routeKey(target);
    const existingDecision = pending.get(key);
    if (existingDecision) await existingDecision;
    // 等待旧决策期间可能发生手动切回；此后创建的新尝试必须归入新世代。
    const generation = decisionGeneration;
    const current = routeFor(key);
    if (!enabled) return connect('primary', target);
    if (current?.active === 'backup') {
      try {
        return await connect('backup', target);
      } catch (error) {
        if (generation === decisionGeneration) {
          setRoute(key, { ...current, active: 'unavailable', reason: 'BACKUP_PROXY_FAILED', changedAt: new Date().toISOString() });
        }
        throw error;
      }
    }
    if (current?.active === 'unavailable' && current.reason === 'BACKUP_PROXY_FAILED') {
      // 失败决策同样固定到本会话，防止浏览器刷新或稍晚到达的并发请求形成重试风暴。
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '主备代理本次均无法建立目标连接，请检查后重启环境', { retryable: true });
    }

    const attempt = (async (): Promise<Socket> => {
      try {
        return await connect('primary', target);
      } catch (primaryError) {
        const classification = classify(primaryError);
        const routeKey = classification.scope === 'profile' ? options.profileId : key;
        try {
          const socket = await connect('backup', target);
          if (generation === decisionGeneration) setRoute(routeKey, {
            profileId: options.profileId,
            scope: classification.scope,
            host: classification.scope === 'host' ? host : undefined,
            active: 'backup',
            backupProxyId: options.backupProxyId,
            reason: classification.reason,
            changedAt: new Date().toISOString(),
            pinnedForSession: true,
            backupExitIp: backupExit?.ip,
            backupExitIpCheckedAt: backupExit?.checkedAt,
          });
          return socket;
        } catch {
          if (generation === decisionGeneration) setRoute(routeKey, {
            profileId: options.profileId,
            scope: classification.scope,
            host: classification.scope === 'host' ? host : undefined,
            active: 'unavailable',
            backupProxyId: options.backupProxyId,
            reason: 'BACKUP_PROXY_FAILED',
            changedAt: new Date().toISOString(),
            pinnedForSession: true,
          });
          throw primaryError;
        }
      }
    })();
    const decision = attempt.then(() => undefined, () => undefined);
    pending.set(key, decision);
    try {
      return await attempt;
    } finally {
      if (pending.get(key) === decision) pending.delete(key);
    }
  };

  const relay = await startRelay(primary, {
    upstream: options.upstream,
    fallbackUpstream: options.fallbackUpstream,
    timeoutMs,
    tunnel: connectWithFailover,
  });
  return {
    ...relay,
    getStatus: status,
    getDecisionGeneration: () => decisionGeneration,
    reportPrimaryStreamFailure: (target, generation) => {
      if (!enabled || profileRoute || (generation !== undefined && generation !== decisionGeneration)) return;
      const { key, host } = routeKey(target);
      if (routes.has(key)) return;
      setRoute(key, {
        profileId: options.profileId,
        scope: 'host',
        host,
        active: 'backup',
        backupProxyId: options.backupProxyId,
        reason: 'PRIMARY_TARGET_STREAM_FAILED',
        changedAt: new Date().toISOString(),
        pinnedForSession: true,
        backupExitIp: backupExit?.ip,
        backupExitIpCheckedAt: backupExit?.checkedAt,
      });
    },
    preflightTarget: async (target, path) => {
      const generation = decisionGeneration;
      const probe = async (): Promise<void> => {
        const socket = await connectWithFailover(target);
        await probeConnection(socket, target, path, timeoutMs);
      };
      try {
        await probe();
      } catch (error) {
        const { key } = routeKey(target);
        const current = routeFor(key);
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof Error && 'code' in error ? String(error.code) : '';
        // 证书与输入错误和代理路由无关，不得用备用掩盖目标站或配置问题。
        if (/CERT|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED/i.test(`${code} ${message}`) ||
          (error instanceof ShadowEdgeError && error.code === 'E_PROFILE_INVALID')) throw error;
        if (!enabled || generation !== decisionGeneration || profileRoute || current) throw error;
        // 这里只允许重发固定的无正文 OPTIONS，绝不承载或重放页面应用数据。
        const { host } = routeKey(target);
        setRoute(key, {
          profileId: options.profileId,
          scope: 'host', host, active: 'backup', backupProxyId: options.backupProxyId,
          reason: 'PRIMARY_TARGET_STREAM_FAILED', changedAt: new Date().toISOString(), pinnedForSession: true,
          backupExitIp: backupExit?.ip, backupExitIpCheckedAt: backupExit?.checkedAt,
        });
        await probe();
      }
    },
    updateBackupExitStatus: (next) => {
      // 手动切回后，旧备用出口探测的失败结果不能重新留下重试状态。
      if (profileRoute?.active !== 'backup' && ![...routes.values()].some((route) => route.active === 'backup')) return;
      backupExitStatus = next;
      emit();
    },
    updateBackupExit: (exitIp, checkedAt) => {
      if (profileRoute?.active !== 'backup' && ![...routes.values()].some((route) => route.active === 'backup')) return;
      backupExit = { ip: exitIp, checkedAt };
      backupExitStatus = 'verified';
      if (profileRoute?.active === 'backup') {
        profileRoute = { ...profileRoute, backupExitIp: exitIp, backupExitIpCheckedAt: checkedAt };
      }
      for (const [key, route] of routes) {
        if (route.active === 'backup') {
          routes.set(key, { ...route, backupExitIp: exitIp, backupExitIpCheckedAt: checkedAt });
        }
      }
      emit();
    },
    restorePrimary: () => {
      decisionGeneration += 1;
      profileRoute = undefined;
      routes.clear();
      backupExit = undefined;
      backupExitStatus = undefined;
      const restored = status();
      options.onStatus?.(restored);
      return restored;
    },
  };
}

function isIpv6Literal(host: string): boolean {
  return host.includes(':');
}
