import type { BrowserProfile, ProxyHealth } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { auditFingerprint, geoDistanceKm, MAX_PROXY_GEO_DISTANCE_KM } from '@shadowedge/fingerprint';
import { checkPlatformRegion, siteForProfile } from './platform-policies.js';

/**
 * 启动前闸门（T4）：指纹一致 → 代理可达 → 地理对齐，任一不过拒绝启动。
 * 这是「环境不变脸」承诺的执行点，规则集中在这一个纯函数模块里，可评审可单测。
 */

export interface GateDeps {
  /** 代理健康检查（真实出口 IP/地理），由 handlers 注入。 */
  checkProxy: (proxyId: string) => Promise<ProxyHealth>;
}

export interface GateContext {
  profile: BrowserProfile;
  /** 排障专用：跳过代理两项检查（指纹一致性永不跳过）。 */
  ignoreProxyCheck?: boolean;
}

/** 出口时区严格相等；双方都有坐标时还必须处于同一都会区。 */
function checkGeoAlignment(profile: BrowserProfile, health: ProxyHealth): void {
  const fpTz = profile.fingerprint.timezone;
  const exitTz = health.geo?.timezone;
  if (exitTz && exitTz !== fpTz) {
    throw new ShadowEdgeError(
      'E_PROXY_GEO_MISMATCH',
      `代理出口时区（${exitTz}）与指纹时区（${fpTz}）不一致，启动会暴露地理矛盾`,
      {
        details: {
          exitTimezone: exitTz,
          fingerprintTimezone: fpTz,
          exitIp: health.exitIp,
          country: health.geo?.country,
          suggestion: '更换与画像地区一致的代理，或将画像时区/语言调整为出口所在地',
        },
      },
    );
  }

  const location = profile.fingerprint.geolocation;
  const exitLatitude = health.geo?.latitude;
  const exitLongitude = health.geo?.longitude;
  if (!location || exitLatitude === undefined || exitLongitude === undefined ||
    !Number.isFinite(exitLatitude) || !Number.isFinite(exitLongitude)) return;
  const distanceKm = geoDistanceKm(location, { latitude: exitLatitude, longitude: exitLongitude });
  if (distanceKm <= MAX_PROXY_GEO_DISTANCE_KM) return;
  throw new ShadowEdgeError(
    'E_PROXY_GEO_MISMATCH',
    `指纹坐标与代理出口坐标相距约 ${distanceKm.toFixed(0)} km，超过 ${MAX_PROXY_GEO_DISTANCE_KM} km；`
      + '请清除坐标或重新跟随主代理出口',
    {
      details: {
        fingerprintGeolocation: location,
        exitGeolocation: { latitude: exitLatitude, longitude: exitLongitude },
        distanceKm: Number(distanceKm.toFixed(1)),
        maxDistanceKm: MAX_PROXY_GEO_DISTANCE_KM,
        suggestion: '清除手动坐标，或使用时区、语言与坐标均来自同一出口的代理配置',
      },
    },
  );
}

export async function runLaunchGate(ctx: GateContext, deps: GateDeps): Promise<void> {
  // 第一检：指纹自身一致性（seed 可复现 + 维度自洽），永远不可跳过。
  const audit = auditFingerprint(ctx.profile.fingerprint);
  if (!audit.consistent) {
    throw new ShadowEdgeError('E_FINGERPRINT_INCONSISTENT', `环境「${ctx.profile.name}」指纹一致性审计未通过`, {
      details: { issues: audit.issues },
    });
  }

  if (!ctx.profile.proxyId || ctx.ignoreProxyCheck) return;

  // 第二检：代理可达性（真实出口探测）。主代理故障时先验证备用，不能在中继启动前阻断灾备。
  let health: ProxyHealth;
  try {
    health = await deps.checkProxy(ctx.profile.proxyId);
  } catch (error) {
    const failover = ctx.profile.backupProxyId && ctx.profile.proxyFailover?.enabled !== false
      ? ctx.profile.backupProxyId : undefined;
    if (!failover) {
      if (error instanceof ShadowEdgeError) throw error;
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', `代理不可达: ${(error as Error).message}`, {
        retryable: true,
        cause: error,
      });
    }
    try {
      await deps.checkProxy(failover);
    } catch (backupError) {
      throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '主备代理均不可达，请检查两条代理链路', {
        retryable: true,
        details: {
          primary: (error as Error).message,
          backup: (backupError as Error).message,
        },
        cause: backupError,
      });
    }
    // 灾备允许主备位于不同国家；保持主画像不变，由浏览器顶部条持续披露备用出口。
    return;
  }

  // 第三检：地理对齐，并校验平台站点要求的出口国家/地区。
  checkGeoAlignment(ctx.profile, health);
  try {
    checkPlatformRegion(ctx.profile, health);
  } catch (error) {
    const selected = siteForProfile(ctx.profile);
    const backupProxyId = ctx.profile.backupProxyId && ctx.profile.proxyFailover?.enabled !== false
      ? ctx.profile.backupProxyId : undefined;
    // TikTok 卖家后台允许主代理留在国内，视频等无法连接的资源走匹配地区的备用代理。
    // 主代理国家必须已知，不能用“未知地区”绕过平台闸门；其他平台仍维持原严格策略。
    if (selected?.platformTag !== 'tiktok' || !health.geo?.countryCode || !backupProxyId) throw error;
    const backupHealth = await deps.checkProxy(backupProxyId);
    checkPlatformRegion(ctx.profile, backupHealth);
  }
}
