import type { Socket } from 'node:net';
import { domainToASCII } from 'node:url';
import { ShadowEdgeError } from '@shadowedge/core';
import type { ProfileProxyStatus, ProxyRouteReason, ProxyRouteState, Uuid } from '@shadowedge/core';
import { startRelay, type RelayHandle, type RelayProxy } from './relay.js';
import { openTunnel, type TunnelTarget, type UpstreamHop } from './tunnel.js';

interface FailoverRoute {
  proxy: RelayProxy;
  upstream?: UpstreamHop;
}

export interface FailoverRelayOptions {
  profileId: Uuid;
  primaryProxyId: Uuid;
  backupProxyId: Uuid;
  backup: FailoverRoute;
  upstream?: UpstreamHop;
  timeoutMs?: number;
  enabled?: boolean;
  onStatus?: (status: ProfileProxyStatus) => void;
}

export interface FailoverRelayHandle extends RelayHandle {
  getStatus(): ProfileProxyStatus;
  updateBackupExit(exitIp: string, checkedAt: string): void;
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

/** 每环境独立的主备决策；只在 openTunnel 尚未返回 socket 时换路，绝不重放应用字节。 */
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
  const connectors = {
    primary: { proxy: primary, upstream: options.upstream },
    backup: options.backup,
  };
  const connect = (which: 'primary' | 'backup', target: TunnelTarget): Promise<Socket> => {
    const route = connectors[which];
    return openTunnel({ ...route.proxy }, target, { timeoutMs, upstream: route.upstream });
  };

  const connectWithFailover = async (target: TunnelTarget): Promise<Socket> => {
    const host = normalizedHost(target.host);
    const scheme = target.scheme ?? 'https';
    const key = `${scheme}://${isIpv6Literal(host) ? `[${host}]` : host}:${target.port}`;
    const existingDecision = pending.get(key);
    if (existingDecision) await existingDecision;
    const current = routeFor(key);
    if (!enabled) return connect('primary', target);
    if (current?.active === 'backup') {
      try {
        return await connect('backup', target);
      } catch (error) {
        setRoute(key, { ...current, active: 'unavailable', reason: 'BACKUP_PROXY_FAILED', changedAt: new Date().toISOString() });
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
          setRoute(routeKey, {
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
          setRoute(routeKey, {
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
    timeoutMs,
    tunnel: connectWithFailover,
  });
  return {
    ...relay,
    getStatus: status,
    updateBackupExit: (exitIp, checkedAt) => {
      backupExit = { ip: exitIp, checkedAt };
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
  };
}

function isIpv6Literal(host: string): boolean {
  return host.includes(':');
}
