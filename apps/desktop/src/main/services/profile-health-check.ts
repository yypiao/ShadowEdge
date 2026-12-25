import {
  LOCAL_BACKUP_PROXY_ID,
  type CloudProfileHealthCheckBundle,
  type ProfileGeoAlignmentResult,
  type ProfileHealthCheckIssue,
  type ProfileHealthCheckReport,
  type ProfileHealthCheckStatus,
  type ProxyCredential,
  type ProxyHealth,
  type ResolvedLaunchProxy,
  type Uuid,
} from '@shadowedge/core';
import { auditFingerprint, geoDistanceKm, MAX_PROXY_GEO_DISTANCE_KM } from '@shadowedge/fingerprint';
import { checkProxyHealth, resolveLocalUpstream, type HealthCheckOptions, type UpstreamHop } from '@shadowedge/proxy';

export type ProfileProxyProbeFn = (
  credential: ProxyCredential,
  password: string | undefined,
  options?: HealthCheckOptions,
) => Promise<ProxyHealth>;

export interface ResolvedProbeEndpoint {
  proxy: ResolvedLaunchProxy;
  release?: () => Promise<void>;
}

export interface RunProfileHealthCheckOptions {
  ownerId: Uuid;
  probeProxy?: ProfileProxyProbeFn;
  /** 可选：将 clash-verge 等动态提供方解析为实际可连通的本地端点，体检结束后自动 release。 */
  resolveEndpoint?: (px: ResolvedLaunchProxy) => Promise<ResolvedProbeEndpoint>;
  onProxyChecked?: (proxyId: Uuid, health: ProxyHealth) => Promise<void> | void;
}

function toProxyCredential(ownerId: Uuid, px: ResolvedLaunchProxy): ProxyCredential {
  return {
    id: px.id,
    orgId: ownerId,
    label: px.label,
    protocol: px.protocol,
    host: px.host,
    port: px.port,
    username: px.username,
    tags: [],
  };
}

function toUpstreamHop(px: ResolvedLaunchProxy): UpstreamHop {
  return {
    protocol: px.protocol === 'socks5' ? 'socks5' : 'http',
    host: px.host,
    port: px.port,
    username: px.username,
    password: px.password,
  };
}

function makeFailedHealth(proxyId: Uuid, error: string): ProxyHealth {
  return {
    proxyId,
    checkedAt: new Date().toISOString(),
    reachable: false,
    error,
  };
}

function evaluateGeoAlignment(
  bundle: CloudProfileHealthCheckBundle,
  primary: ProxyHealth | undefined,
): ProfileGeoAlignmentResult {
  const fp = bundle.profile.fingerprint;
  if (!bundle.profile.proxyId || !primary?.reachable) {
    return {
      status: 'skipped',
      fingerprintTimezone: fp.timezone,
      detail: !bundle.profile.proxyId ? '宿主机直连模式，未执行代理地理对齐' : '主链不可达，跳过地理对齐校验',
    };
  }

  const exitTz = primary.geo?.timezone;
  const exitCountry = primary.geo?.country;
  const exitCountryCode = primary.geo?.countryCode;

  if (exitTz && exitTz !== fp.timezone) {
    return {
      status: 'mismatch',
      fingerprintTimezone: fp.timezone,
      exitTimezone: exitTz,
      exitCountry,
      exitCountryCode,
      detail: `出口时区（${exitTz}）与设备指纹时区（${fp.timezone}）不一致，启动将被闸门拦截`,
    };
  }

  const location = fp.geolocation;
  const exitLat = primary.geo?.latitude;
  const exitLon = primary.geo?.longitude;
  if (
    location &&
    exitLat !== undefined &&
    exitLon !== undefined &&
    Number.isFinite(exitLat) &&
    Number.isFinite(exitLon)
  ) {
    const distanceKm = Number(
      geoDistanceKm(location, { latitude: exitLat, longitude: exitLon }).toFixed(1),
    );
    if (distanceKm > MAX_PROXY_GEO_DISTANCE_KM) {
      return {
        status: 'mismatch',
        fingerprintTimezone: fp.timezone,
        exitTimezone: exitTz,
        exitCountry,
        exitCountryCode,
        distanceKm,
        maxDistanceKm: MAX_PROXY_GEO_DISTANCE_KM,
        detail: `指纹坐标与代理出口坐标相距约 ${distanceKm.toFixed(0)} km（上限 ${MAX_PROXY_GEO_DISTANCE_KM} km）`,
      };
    }
    return {
      status: 'aligned',
      fingerprintTimezone: fp.timezone,
      exitTimezone: exitTz,
      exitCountry,
      exitCountryCode,
      distanceKm,
      maxDistanceKm: MAX_PROXY_GEO_DISTANCE_KM,
      detail: exitTz ? `时区与地理坐标对齐（${exitTz}）` : '地理坐标已对齐',
    };
  }

  return {
    status: 'aligned',
    fingerprintTimezone: fp.timezone,
    exitTimezone: exitTz,
    exitCountry,
    exitCountryCode,
    detail: exitTz ? `时区对齐（${exitTz}）` : '出口可达（未返回时区元数据）',
  };
}

/**
 * 执行云端设备的完整体检：指纹自洽审计 + L1/L2 多跳代理实测 + 地理/时区对齐预检。
 */
export async function runProfileHealthCheck(
  bundle: CloudProfileHealthCheckBundle,
  options: RunProfileHealthCheckOptions,
): Promise<ProfileHealthCheckReport> {
  const probeProxy = options.probeProxy ?? checkProxyHealth;
  const { profile, resolvedProxies, proxyErrors = {} } = bundle;
  const checkedAt = new Date().toISOString();

  const fingerprintAudit = auditFingerprint(profile.fingerprint);
  const directMode = !profile.proxyId;

  const probeChain = async (exitId: Uuid, upstreamIds: Uuid[]): Promise<ProxyHealth> => {
    const releases: Array<() => Promise<void>> = [];
    const resolveNode = async (nodeId: Uuid, roleLabel: string): Promise<ResolvedLaunchProxy> => {
      if (nodeId === LOCAL_BACKUP_PROXY_ID) {
        const local = resolveLocalUpstream();
        return {
          id: LOCAL_BACKUP_PROXY_ID,
          label: '本地代理',
          protocol: local.protocol,
          host: local.host,
          port: local.port,
          provider: 'manual',
          source: 'byo',
        };
      }
      const err = proxyErrors[nodeId];
      const rawPx = resolvedProxies[nodeId];
      if (err || !rawPx) {
        throw new Error(err ?? `${roleLabel}节点 ${nodeId} 不存在或不可用`);
      }
      if (options.resolveEndpoint) {
        const resolved = await options.resolveEndpoint(rawPx);
        if (resolved.release) releases.push(resolved.release);
        return resolved.proxy;
      }
      return rawPx;
    };

    try {
      const upstreams: UpstreamHop[] = [];
      for (const uid of upstreamIds) {
        const upx = await resolveNode(uid, '前置代理');
        upstreams.push(toUpstreamHop(upx));
      }
      const exitPx = await resolveNode(exitId, '出口代理');
      const health = await probeProxy(
        toProxyCredential(options.ownerId, exitPx),
        exitPx.password,
        upstreams.length > 0 ? { upstreams } : undefined,
      );
      if (options.onProxyChecked && exitId !== LOCAL_BACKUP_PROXY_ID) {
        try {
          await options.onProxyChecked(exitId, health);
        } catch {
          // 回写云端健康态失败不影响体检结果返回
        }
      }
      return health;
    } catch (error) {
      return makeFailedHealth(exitId, error instanceof Error ? error.message : String(error));
    } finally {
      await Promise.all(releases.map((fn) => fn().catch(() => undefined)));
    }
  };

  const upstreamCache = new Map<Uuid, Promise<ProxyHealth>>();
  const probeSingleUpstream = (upstreamId: Uuid): Promise<ProxyHealth> => {
    const cached = upstreamCache.get(upstreamId);
    if (cached) return cached;
    const task = probeChain(upstreamId, []);
    upstreamCache.set(upstreamId, task);
    return task;
  };

  const primaryUpstreamIds = profile.proxyUpstreamIds ?? [];
  const backupUpstreamIds = profile.backupProxyUpstreamIds ?? [];

  let primary: ProxyHealth | undefined;
  let primaryUpstreams: ProxyHealth[] | undefined;
  if (profile.proxyId) {
    primary = await probeChain(profile.proxyId, primaryUpstreamIds);
    // 主链失败且配置了前置多跳时，补测各前置节点帮助定位故障跳
    if (!primary.reachable && primaryUpstreamIds.length > 0) {
      primaryUpstreams = await Promise.all(primaryUpstreamIds.map(probeSingleUpstream));
    }
  }

  let backup: ProxyHealth | undefined;
  let backupUpstreams: ProxyHealth[] | undefined;
  if (profile.backupProxyId) {
    backup = await probeChain(profile.backupProxyId, backupUpstreamIds);
    if (!backup.reachable && backupUpstreamIds.length > 0) {
      backupUpstreams = await Promise.all(backupUpstreamIds.map(probeSingleUpstream));
    }
  }

  const geoAlignment = evaluateGeoAlignment(bundle, primary);
  const issues: ProfileHealthCheckIssue[] = [];

  if (!fingerprintAudit.consistent) {
    issues.push({
      severity: 'error',
      code: 'E_FINGERPRINT_INCONSISTENT',
      message: `指纹自洽审计未通过：${fingerprintAudit.issues.join('；') || '存在维度冲突'}`,
    });
  }

  const failoverEnabled = profile.proxyFailover?.enabled !== false;
  if (directMode) {
    issues.push({
      severity: 'warn',
      code: 'W_PROXY_DIRECT',
      message: '当前为宿主机直连模式，未绑定独立代理出口',
    });
  } else if (primary && !primary.reachable) {
    const failedUpstream = primaryUpstreams?.find((u) => !u.reachable);
    const hopHint = failedUpstream
      ? `（前置跳 ${resolvedProxies[failedUpstream.proxyId]?.label ?? failedUpstream.proxyId} 不可达）`
      : '';
    if (backup?.reachable && failoverEnabled) {
      issues.push({
        severity: 'warn',
        code: 'W_PRIMARY_FAILOVER_READY',
        message: `L1 主链不可达${hopHint}：${primary.error ?? '连接超时'}；L2 备链可用（${backup.latencyMs ?? '—'} ms）`,
      });
    } else {
      issues.push({
        severity: 'error',
        code: 'E_PRIMARY_PROXY_UNREACHABLE',
        message: `L1 主链不可达${hopHint}：${primary.error ?? '连接超时'}`,
      });
    }
  }

  if (profile.backupProxyId && backup && !backup.reachable) {
    const primaryOk = Boolean(primary?.reachable);
    issues.push({
      severity: primaryOk ? 'warn' : 'error',
      code: 'W_BACKUP_PROXY_UNREACHABLE',
      message: `L2 备链不可达：${backup.error ?? '连接超时'}`,
    });
  }

  if (geoAlignment.status === 'mismatch') {
    issues.push({
      severity: 'error',
      code: 'E_PROXY_GEO_MISMATCH',
      message: geoAlignment.detail ?? '代理出口地理/时区与设备指纹不一致',
    });
  }

  let status: ProfileHealthCheckStatus = 'healthy';
  if (issues.some((i) => i.severity === 'error')) {
    status = 'unhealthy';
  } else if (issues.some((i) => i.severity === 'warn')) {
    status = 'degraded';
  }

  let summary = '全部检测项通过';
  if (status === 'healthy') {
    const parts: string[] = [];
    if (primary?.latencyMs !== undefined) parts.push(`L1 ${primary.latencyMs} ms`);
    if (backup?.reachable && backup.latencyMs !== undefined) parts.push(`L2 ${backup.latencyMs} ms`);
    if (primary?.exitIp) parts.push(`出口 ${primary.exitIp}`);
    summary = parts.length > 0 ? `体检通过 · ${parts.join(' · ')}` : '体检通过';
  } else {
    summary = issues[0]?.message ?? (status === 'unhealthy' ? '存在阻断项' : '存在告警项');
  }

  return {
    profileId: profile.id,
    checkedAt,
    status,
    summary,
    directMode,
    primary,
    backup,
    primaryUpstreams,
    backupUpstreams,
    geoAlignment,
    fingerprintAudit,
    issues,
  };
}
