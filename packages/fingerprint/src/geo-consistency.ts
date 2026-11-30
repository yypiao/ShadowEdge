import lookupTimezone from '@photostructure/tz-lookup';
import type { FingerprintProfile, GeoCoordinates } from '@shadowedge/core';

// IP 地理库可能落到邻近城市，距离闸门只拦截明显的跨区域矛盾。
export const MAX_PROXY_GEO_DISTANCE_KM = 1000;

const CLOCK_SAMPLE_DATES = [
  Date.UTC(2026, 0, 1),
  Date.UTC(2026, 3, 1),
  Date.UTC(2026, 6, 1),
  Date.UTC(2026, 9, 1),
];

function canonicalTimezone(timezone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function sameClockRules(left: string, right: string): boolean {
  const leftZone = canonicalTimezone(left);
  const rightZone = canonicalTimezone(right);
  if (!leftZone || !rightZone) return false;
  if (leftZone === rightZone) return true;

  const formatOptions: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  };
  const leftFormatter = new Intl.DateTimeFormat('en-US', { ...formatOptions, timeZone: leftZone });
  const rightFormatter = new Intl.DateTimeFormat('en-US', { ...formatOptions, timeZone: rightZone });
  return CLOCK_SAMPLE_DATES.every((timestamp) =>
    leftFormatter.format(timestamp) === rightFormatter.format(timestamp));
}

function nearbyCoordinates(location: GeoCoordinates): GeoCoordinates[] {
  const points = [location];
  // 压缩后的离线时区边界在交界处可能有误差，邻点采样避免误拒合法配置。
  for (const offset of [-0.15, 0.15]) {
    points.push(
      { latitude: Math.max(-90, Math.min(90, location.latitude + offset)), longitude: location.longitude },
      { latitude: location.latitude, longitude: Math.max(-180, Math.min(180, location.longitude + offset)) },
    );
  }
  return points;
}

/** 只拦截可证明的地理矛盾；同 clock 的 IANA 区域不会被离线边界误差误判。 */
export function findGeolocationTimezoneIssue(
  timezone: string,
  location: FingerprintProfile['geolocation'],
): string | undefined {
  if (!location) return undefined;
  const configuredZone = canonicalTimezone(timezone);
  if (!configuredZone) return undefined;

  const locationZones = new Set(
    nearbyCoordinates(location).map((point) => lookupTimezone(point.latitude, point.longitude)),
  );
  if ([...locationZones].some((zone) => sameClockRules(zone, configuredZone))) return undefined;
  return `地理坐标（${location.latitude}, ${location.longitude}）与时区 ${timezone} 不一致；`
    + `该位置推算时区为 ${[...locationZones].join(' / ')}`;
}

export function geoDistanceKm(left: GeoCoordinates, right: GeoCoordinates): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const latitudeDelta = radians(right.latitude - left.latitude);
  const longitudeDelta = radians(right.longitude - left.longitude);
  const leftLatitude = radians(left.latitude);
  const rightLatitude = radians(right.latitude);
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(leftLatitude) * Math.cos(rightLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}
