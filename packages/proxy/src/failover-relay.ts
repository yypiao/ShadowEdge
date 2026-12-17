import type { Socket } from 'node:net';
import { ShadowEdgeError } from '@shadowedge/core';
import type {
  ProfileProxyStatus,
  ProxyResourceRoute,
  ProxyRouteReason,
  ProxyRouteState,
  Uuid,
} from '@shadowedge/core';
import { probeConnection } from './connection-preflight.js';
import { startRelay, type RelayHandle, type RelayProxy } from './relay.js';
import { normalizeProxyTarget } from './resource-routes.js';
import { connectDirect, createTunnelConnector, type TunnelTarget, type UpstreamHop } from './tunnel.js';

interface FailoverRoute {
  proxy: RelayProxy;
  upstream?: UpstreamHop;
  upstreams?: UpstreamHop[];
  fallbackUpstream?: UpstreamHop;
}

export interface FailoverRelayTiming {
  globalFailureWindowMs: number;
  globalFailureHostThreshold: number;
  hostCooldownsMs: number[];
  evidenceMinIntervalMs: number;
  evidenceRequired: number;
  recoverySuccessThreshold: number;
  recoveryDelaysMs: number[];
}

const CONNECTION_STATS_EMIT_INTERVAL_MS = 5_000;

const DEFAULT_TIMING: FailoverRelayTiming = {
  globalFailureWindowMs: 10_000,
  globalFailureHostThreshold: 3,
  hostCooldownsMs: [2_000],
  evidenceMinIntervalMs: 60_000,
  evidenceRequired: 3,
  recoverySuccessThreshold: 3,
  recoveryDelaysMs: [2_000],
};

export interface FailoverRelayOptions {
  profileId: Uuid;
  /** undefined 表示主线路为宿主机直连。 */
  primaryProxyId?: Uuid;
  backupProxyId: Uuid;
  backup: FailoverRoute;
  upstream?: UpstreamHop;
  upstreams?: UpstreamHop[];
  fallbackUpstream?: UpstreamHop;
  timeoutMs?: number;
  enabled?: boolean;
  resourceRoutes?: ProxyResourceRoute[];
  /** 兼容旧调用方；默认绝不把单目标故障扩散到整个环境。 */
  globalFailover?: boolean;
  /** 兼容旧调用方；默认绝不自动学习固定备用规则。 */
  automaticResourceLearning?: boolean;
  /** 强制实时完整链路检查；全局故障判定和恢复都不能读取健康缓存。 */
  checkPrimary?: () => Promise<boolean>;
  onResourceRouteLearned?: (route: ProxyResourceRoute) => void;
  onStatus?: (status: ProfileProxyStatus) => void;
  /** 测试时序注入；生产始终使用上面的保守默认值。 */
  timing?: Partial<FailoverRelayTiming>;
}

export interface FailoverRelayHandle extends RelayHandle {
  getStatus(): ProfileProxyStatus;
  updateBackupExit(exitIp: string, checkedAt: string): void;
  updateBackupExitStatus(status: 'checking' | 'retry-scheduled'): void;
  upsertResourceRoute(route: ProxyResourceRoute): void;
  removeResourceRoute(target: TunnelTarget): void;
  /** 只清除临时决策；固定资源规则与既有连接均不受影响。 */
  restorePrimary(): ProfileProxyStatus;
  /** 固定 OPTIONS 安全预检；仅允许该无正文请求在确认主链路失败后换路重试一次。 */
  preflightTarget(target: TunnelTarget, path: string): Promise<void>;
  getDecisionGeneration(): number;
  /** Chromium 已确认主路由传流失败；只影响后续新连接，不重放当前应用字节。 */
  reportPrimaryStreamFailure(target: TunnelTarget, generation?: number): void;
}

interface FailureClassification {
  reason: ProxyRouteReason;
  scope: 'host' | 'profile';
}

interface Evidence {
  firstEvidenceAt: number;
  lastEvidenceAt: number;
  count: number;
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

const iso = (timestamp: number): string => new Date(timestamp).toISOString();

const targetFromKey = (key: string): ReturnType<typeof normalizeProxyTarget> => {
  const separator = key.lastIndexOf(':');
  const host = key.startsWith('[') ? key.slice(1, key.indexOf(']')) : key.slice(0, separator);
  const port = Number(key.slice(separator + 1));
  return normalizeProxyTarget({
    host,
    port,
    scheme: port === 80 ? 'http' : 'https',
  });
};

/** 固定资源分流与临时故障熔断共用中继，但状态、学习和恢复边界完全分离。 */
export async function startFailoverRelay(
  primary: RelayProxy | undefined,
  options: FailoverRelayOptions,
): Promise<FailoverRelayHandle> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const enabled = options.enabled ?? true;
  const timing: FailoverRelayTiming = { ...DEFAULT_TIMING, ...options.timing };
  const resourceRoutes = new Map<string, ProxyResourceRoute>();
  const routes = new Map<string, ProxyRouteState>();
  const pending = new Map<string, Promise<void>>();
  const failureCounts = new Map<string, number>();
  const primarySuccesses = new Map<string, number>();
  const evidence = new Map<string, Evidence>();
  const evidenceChecks = new Map<string, Promise<void>>();
  const pendingStreamEvidence = new Set<string>();
  const recentFailures: Array<{ key: string; at: number }> = [];
  const recentProxyConnectFailures: number[] = [];
  let profileRoute: ProxyRouteState | undefined;
  let backupExit: { ip: string; checkedAt: string } | undefined;
  let backupExitStatus: ProfileProxyStatus['backupExitStatus'];
  let decisionGeneration = 0;
  let globalCheck: Promise<void> | undefined;
  let primaryCheck: Promise<boolean> | undefined;
  let recoveryTimer: NodeJS.Timeout | undefined;
  let recoveryAttempts = 0;
  let recoverySuccesses = 0;
  let nextRecoveryProbeAt: string | undefined;
  const connectionStats = { primary: 0, backup: 0 };
  let connectionStatsTimer: NodeJS.Timeout | undefined;
  let closed = false;

  for (const route of options.resourceRoutes ?? []) {
    resourceRoutes.set(normalizeProxyTarget(route).key, route);
  }

  const fixedState = (route: ProxyResourceRoute): ProxyRouteState => ({
    profileId: options.profileId,
    scope: 'host',
    host: normalizeProxyTarget(route).domain,
    port: route.port,
    scheme: route.scheme,
    active: 'backup',
    backupProxyId: options.backupProxyId,
    reason: 'RESOURCE_REQUIRES_BACKUP',
    changedAt: route.updatedAt,
    kind: 'fixed-resource',
    pinnedForSession: true,
    resourceRouteSource: route.source,
    backupExitIp: backupExit?.ip,
    backupExitIpCheckedAt: backupExit?.checkedAt,
  });

  const status = (): ProfileProxyStatus => {
    const hostRoutes = [...resourceRoutes.values()].map(fixedState).concat([...routes.values()]);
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
      connectionStats: { ...connectionStats },
      backupExitStatus,
      primaryRecovery: profileRoute ? {
        consecutiveSuccesses: recoverySuccesses,
        nextProbeAt: nextRecoveryProbeAt,
      } : undefined,
      switchedHostCount: profileRoute?.active === 'backup' ? 0 : backups,
      routes: [...(profileRoute ? [profileRoute] : []), ...hostRoutes]
        .sort((a, b) => b.changedAt.localeCompare(a.changedAt)),
    };
  };
  const emit = () => {
    if (connectionStatsTimer) {
      clearTimeout(connectionStatsTimer);
      connectionStatsTimer = undefined;
    }
    options.onStatus?.(status());
  };
  const scheduleConnectionStatsEmit = () => {
    if (closed || connectionStatsTimer) return;
    connectionStatsTimer = setTimeout(() => {
      connectionStatsTimer = undefined;
      if (!closed) options.onStatus?.(status());
    }, CONNECTION_STATS_EMIT_INTERVAL_MS);
    connectionStatsTimer.unref();
  };
  const hasActiveBackup = () => profileRoute?.active === 'backup' || resourceRoutes.size > 0 ||
    [...routes.values()].some((route) => route.active === 'backup');

  const checkPrimaryShared = (): Promise<boolean> => {
    if (primaryCheck) return primaryCheck;
    primaryCheck = (async () => {
      if (!options.checkPrimary) return false;
      try { return await options.checkPrimary(); } catch { return false; }
    })().finally(() => { primaryCheck = undefined; });
    return primaryCheck;
  };

  const setHostRoute = (key: string, next: ProxyRouteState): void => {
    if (!routes.has(key) && routes.size >= 1024) {
      const oldest = routes.keys().next().value;
      if (oldest) routes.delete(oldest);
    }
    routes.set(key, next);
    emit();
  };

  const cooldownFor = (failures: number): number =>
    timing.hostCooldownsMs[Math.min(failures - 1, timing.hostCooldownsMs.length - 1)]!;

  const temporaryHostRoute = (
    key: string,
    active: 'backup' | 'unavailable',
    reason: ProxyRouteReason,
  ): ProxyRouteState => {
    const target = targetFromKey(key);
    const failures = (failureCounts.get(key) ?? 0) + 1;
    failureCounts.set(key, failures);
    primarySuccesses.delete(key);
    const cooldown = cooldownFor(failures);
    const now = Date.now();
    return {
      profileId: options.profileId,
      scope: 'host',
      host: target.host,
      port: target.port,
      scheme: target.scheme,
      active,
      backupProxyId: options.backupProxyId,
      reason,
      changedAt: iso(now),
      kind: 'temporary-host',
      pinnedForSession: false,
      retryPrimaryAt: cooldown > 0 ? iso(now + cooldown) : undefined,
      backupExitIp: backupExit?.ip,
      backupExitIpCheckedAt: backupExit?.checkedAt,
    };
  };

  const clearRecoveryTimer = (): void => {
    if (recoveryTimer) clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    nextRecoveryProbeAt = undefined;
  };

  const clearTemporary = (): void => {
    decisionGeneration += 1;
    profileRoute = undefined;
    routes.clear();
    failureCounts.clear();
    primarySuccesses.clear();
    evidence.clear();
    pendingStreamEvidence.clear();
    recentFailures.length = 0;
    recentProxyConnectFailures.length = 0;
    backupExit = undefined;
    backupExitStatus = undefined;
    recoveryAttempts = 0;
    recoverySuccesses = 0;
    clearRecoveryTimer();
  };

  const restorePrimary = (): ProfileProxyStatus => {
    clearTemporary();
    const restored = status();
    options.onStatus?.(restored);
    return restored;
  };

  function scheduleRecovery(): void {
    if (closed || !profileRoute || !options.checkPrimary || recoveryTimer) return;
    const delay = timing.recoveryDelaysMs[Math.min(recoveryAttempts, timing.recoveryDelaysMs.length - 1)]!;
    nextRecoveryProbeAt = iso(Date.now() + delay);
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      nextRecoveryProbeAt = undefined;
      void runRecovery(decisionGeneration);
    }, delay);
    recoveryTimer.unref();
  }

  async function runRecovery(generation: number): Promise<void> {
    if (closed || generation !== decisionGeneration || !profileRoute || !options.checkPrimary) return;
    const healthy = await checkPrimaryShared();
    if (closed || generation !== decisionGeneration || !profileRoute) return;
    if (healthy) {
      recoverySuccesses += 1;
      if (recoverySuccesses >= timing.recoverySuccessThreshold) {
        restorePrimary();
        return;
      }
    } else {
      recoverySuccesses = 0;
    }
    recoveryAttempts += 1;
    emit();
    scheduleRecovery();
  }

  function enterGlobalOutage(reason: ProxyRouteReason = 'PRIMARY_PROXY_GLOBAL_OUTAGE'): void {
    if (closed || profileRoute) return;
    clearTemporary();
    profileRoute = {
      profileId: options.profileId,
      scope: 'profile',
      active: 'backup',
      backupProxyId: options.backupProxyId,
      reason,
      changedAt: iso(Date.now()),
      kind: 'temporary-profile',
      pinnedForSession: false,
      backupExitIp: backupExit?.ip,
      backupExitIpCheckedAt: backupExit?.checkedAt,
    };
    emit();
    scheduleRecovery();
  }

  function confirmGlobalOutage(reason: ProxyRouteReason): void {
    if (profileRoute || globalCheck || !options.checkPrimary) return;
    const generation = decisionGeneration;
    globalCheck = (async () => {
      const healthy = await checkPrimaryShared();
      if (!closed && generation === decisionGeneration && !healthy) enterGlobalOutage(reason);
    })().finally(() => { globalCheck = undefined; });
  }

  function notePrimaryFailure(key: string, classification: FailureClassification): 'host' | 'profile' {
    if (!options.globalFailover) return 'host';
    if (classification.scope === 'profile') {
      // 认证错误是确定性的；TCP 抖动只兜底当前主机，必须由完整链路或连续失败确认全局故障。
      if (classification.reason === 'PRIMARY_PROXY_AUTH_FAILED') {
        enterGlobalOutage(classification.reason);
        return 'profile';
      }
      const now = Date.now();
      recentProxyConnectFailures.push(now);
      const cutoff = now - timing.globalFailureWindowMs;
      while (recentProxyConnectFailures[0] && recentProxyConnectFailures[0] < cutoff) recentProxyConnectFailures.shift();
      if (options.checkPrimary) confirmGlobalOutage(classification.reason);
      else if (recentProxyConnectFailures.length >= timing.globalFailureHostThreshold) {
        enterGlobalOutage(classification.reason);
        return 'profile';
      }
      return 'host';
    }
    const now = Date.now();
    recentFailures.push({ key, at: now });
    const cutoff = now - timing.globalFailureWindowMs;
    while (recentFailures[0] && recentFailures[0].at < cutoff) recentFailures.shift();
    if (new Set(recentFailures.map((item) => item.key)).size >= timing.globalFailureHostThreshold) {
      confirmGlobalOutage('PRIMARY_PROXY_GLOBAL_OUTAGE');
    }
    return 'host';
  }

  function recordResourceEvidence(key: string): void {
    if (!options.automaticResourceLearning || !options.checkPrimary || !options.onResourceRouteLearned || profileRoute ||
      resourceRoutes.has(key) || evidenceChecks.has(key)) return;
    const previous = evidence.get(key);
    const now = Date.now();
    if (previous && now - previous.lastEvidenceAt < timing.evidenceMinIntervalMs) return;
    const generation = decisionGeneration;
    const target = targetFromKey(key);
    const check = (async () => {
      const healthy = await checkPrimaryShared();
      if (closed || generation !== decisionGeneration) return;
      if (!healthy) {
        enterGlobalOutage();
        return;
      }
      if (profileRoute || resourceRoutes.has(key)) return;
      const current = evidence.get(key);
      const checkedAt = Date.now();
      if (current && checkedAt - current.lastEvidenceAt < timing.evidenceMinIntervalMs) return;
      const next: Evidence = current ? {
        firstEvidenceAt: current.firstEvidenceAt,
        lastEvidenceAt: checkedAt,
        count: current.count + 1,
      } : { firstEvidenceAt: checkedAt, lastEvidenceAt: checkedAt, count: 1 };
      if (next.count < timing.evidenceRequired) {
        evidence.set(key, next);
        return;
      }
      const route: ProxyResourceRoute = {
        profileId: options.profileId,
        host: target.host,
        port: target.port,
        scheme: target.scheme,
        mode: 'backup-only',
        source: 'learned',
        evidenceCount: next.count,
        lastEvidenceAt: iso(checkedAt),
        createdAt: iso(checkedAt),
        updatedAt: iso(checkedAt),
      };
      resourceRoutes.set(key, route);
      routes.delete(key);
      evidence.delete(key);
      failureCounts.delete(key);
      primarySuccesses.delete(key);
      decisionGeneration += 1;
      try { options.onResourceRouteLearned?.(route); } catch { /* 内存规则仍保护当前会话。 */ }
      emit();
    })().finally(() => { evidenceChecks.delete(key); });
    evidenceChecks.set(key, check);
  }

  const connectors = {
    primary: primary
      ? createTunnelConnector({ ...primary }, {
        timeoutMs, upstream: options.upstream, upstreams: options.upstreams,
        fallbackUpstream: options.fallbackUpstream,
      })
      : (target: TunnelTarget) => connectDirect(target, { timeoutMs }),
    backup: createTunnelConnector({ ...options.backup.proxy }, {
      timeoutMs, upstream: options.backup.upstream, upstreams: options.backup.upstreams,
      fallbackUpstream: options.backup.fallbackUpstream,
    }),
  };
  const connect = (which: 'primary' | 'backup', target: TunnelTarget): Promise<Socket> =>
    connectors[which](target);

  const connectBackup = async (target: TunnelTarget, key: string): Promise<Socket> => {
    const socket = await connect('backup', target);
    connectionStats.backup += 1;
    scheduleConnectionStatsEmit();
    if (pendingStreamEvidence.delete(key)) recordResourceEvidence(key);
    return socket;
  };

  const connectWithFailover = async (target: TunnelTarget): Promise<Socket> => {
    const normalized = normalizeProxyTarget(target);
    const { key } = normalized;
    const existingDecision = pending.get(key);
    if (existingDecision) await existingDecision;
    const generation = decisionGeneration;
    if (!enabled) return connect('primary', target);
    if (resourceRoutes.has(key)) return connect('backup', target);
    const current = profileRoute ?? routes.get(key);
    const coolingDown = current?.retryPrimaryAt !== undefined && Date.now() < Date.parse(current.retryPrimaryAt);
    if (current?.active === 'backup' && (current.scope === 'profile' || coolingDown)) {
      try {
        return await connectBackup(target, key);
      } catch (error) {
        if (generation === decisionGeneration) {
          const failed = { ...current, active: 'unavailable' as const, reason: 'BACKUP_PROXY_FAILED' as const,
            changedAt: iso(Date.now()) };
          if (current.scope === 'profile') profileRoute = failed;
          else setHostRoute(key, failed);
          emit();
        }
        throw error;
      }
    }
    if (current?.active === 'unavailable' && coolingDown) {
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '主备代理暂时均不可用，将在冷却后重试主代理', { retryable: true });
    }

    const attempt = (async (): Promise<Socket> => {
      try {
        const socket = await connect('primary', target);
        connectionStats.primary += 1;
        scheduleConnectionStatsEmit();
        recentProxyConnectFailures.length = 0;
        if (current?.scope === 'host') {
          const successes = (primarySuccesses.get(key) ?? 0) + 1;
          if (successes >= timing.recoverySuccessThreshold) {
            routes.delete(key);
            failureCounts.delete(key);
            primarySuccesses.delete(key);
            pendingStreamEvidence.delete(key);
            emit();
          } else {
            primarySuccesses.set(key, successes);
          }
        }
        return socket;
      } catch (primaryError) {
        const classification = classify(primaryError);
        const failureScope = notePrimaryFailure(key, classification);
        try {
          const socket = await connectBackup(target, key);
          if (generation === decisionGeneration) {
            if (failureScope === 'profile') enterGlobalOutage(classification.reason);
            else setHostRoute(key, temporaryHostRoute(key, 'backup', classification.reason));
            if (!profileRoute && classification.scope === 'host') recordResourceEvidence(key);
          }
          return socket;
        } catch {
          if (profileRoute?.scope === 'profile' && classification.scope === 'profile') {
            profileRoute = { ...profileRoute, active: 'unavailable', reason: 'BACKUP_PROXY_FAILED', changedAt: iso(Date.now()) };
            emit();
          } else if (generation === decisionGeneration && failureScope === 'host') {
            setHostRoute(key, temporaryHostRoute(key, 'unavailable', 'BACKUP_PROXY_FAILED'));
          }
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
    upstreams: options.upstreams,
    fallbackUpstream: options.fallbackUpstream,
    timeoutMs,
    tunnel: connectWithFailover,
  });
  return {
    ...relay,
    close: async () => {
      closed = true;
      clearRecoveryTimer();
      if (connectionStatsTimer) clearTimeout(connectionStatsTimer);
      await relay.close();
    },
    getStatus: status,
    getDecisionGeneration: () => decisionGeneration,
    upsertResourceRoute: (route) => {
      const { key } = normalizeProxyTarget(route);
      decisionGeneration += 1;
      resourceRoutes.set(key, route);
      routes.delete(key);
      evidence.delete(key);
      failureCounts.delete(key);
      primarySuccesses.delete(key);
      emit();
    },
    removeResourceRoute: (target) => {
      const { key } = normalizeProxyTarget(target);
      decisionGeneration += 1;
      resourceRoutes.delete(key);
      routes.delete(key);
      evidence.delete(key);
      failureCounts.delete(key);
      primarySuccesses.delete(key);
      emit();
    },
    reportPrimaryStreamFailure: (target, generation) => {
      if (!enabled || profileRoute || (generation !== undefined && generation !== decisionGeneration)) return;
      const { key } = normalizeProxyTarget(target);
      if (resourceRoutes.has(key)) return;
      const current = routes.get(key);
      if (current?.retryPrimaryAt && Date.now() < Date.parse(current.retryPrimaryAt)) return;
      notePrimaryFailure(key, { reason: 'PRIMARY_TARGET_STREAM_FAILED', scope: 'host' });
      const next = temporaryHostRoute(key, 'backup', 'PRIMARY_TARGET_STREAM_FAILED');
      setHostRoute(key, next);
      if (next.retryPrimaryAt && Date.now() < Date.parse(next.retryPrimaryAt)) pendingStreamEvidence.add(key);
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
        const { key } = normalizeProxyTarget(target);
        const current = profileRoute ?? routes.get(key);
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof Error && 'code' in error ? String(error.code) : '';
        if (/CERT|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED/i.test(`${code} ${message}`) ||
          (error instanceof ShadowEdgeError && error.code === 'E_PROFILE_INVALID')) throw error;
        if (!enabled || generation !== decisionGeneration || profileRoute || resourceRoutes.has(key) ||
          (current?.retryPrimaryAt && Date.now() < Date.parse(current.retryPrimaryAt))) throw error;
        notePrimaryFailure(key, { reason: 'PRIMARY_TARGET_STREAM_FAILED', scope: 'host' });
        failureCounts.set(key, Math.max(1, failureCounts.get(key) ?? 0));
        const next = temporaryHostRoute(key, 'backup', 'PRIMARY_TARGET_STREAM_FAILED');
        setHostRoute(key, next);
        pendingStreamEvidence.add(key);
        await probe();
      }
    },
    updateBackupExitStatus: (next) => {
      if (!hasActiveBackup()) return;
      backupExitStatus = next;
      emit();
    },
    updateBackupExit: (exitIp, checkedAt) => {
      if (!hasActiveBackup()) return;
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
    restorePrimary,
  };
}
