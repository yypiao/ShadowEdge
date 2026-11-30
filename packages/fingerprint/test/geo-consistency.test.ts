import { describe, expect, it } from 'vitest';
import {
  auditFingerprint,
  findGeolocationTimezoneIssue,
  generateFingerprint,
  geoDistanceKm,
} from '../src/index.js';

function fingerprintAt(timezone: string, latitude: number, longitude: number) {
  return generateFingerprint({
    seed: `geo-${timezone}-${latitude}-${longitude}`,
    overrides: {
      timezone,
      geolocation: { latitude, longitude, accuracy: 50 },
    },
  });
}

describe('地理坐标与时区一致性', () => {
  it.each([
    ['Europe/Berlin', 52.52, 13.405],
    ['Europe/Berlin', 50.1109, 8.6821],
    ['Europe/London', 51.5074, -0.1278],
    ['Asia/Shanghai', 31.23, 121.47],
  ])('%s 接受同城及同国合理坐标', (timezone, latitude, longitude) => {
    expect(findGeolocationTimezoneIssue(timezone, { latitude, longitude, accuracy: 50 })).toBeUndefined();
  });

  it('拒绝纽约坐标搭配柏林时区', () => {
    const audit = auditFingerprint(fingerprintAt('Europe/Berlin', 40.7128, -74.006));
    expect(audit.consistent).toBe(false);
    expect(audit.issues).toContainEqual(
      expect.stringContaining('地理坐标（40.7128, -74.006）与时区 Europe/Berlin 不一致'),
    );
  });

  it('接受时钟规则相同的 IANA 区域，避免离线边界数据误报', () => {
    expect(findGeolocationTimezoneIssue('Europe/Berlin', {
      latitude: 48.2082, longitude: 16.3738, accuracy: 50,
    })).toBeUndefined();
  });

  it('未配置坐标时不增加审计问题', () => {
    expect(findGeolocationTimezoneIssue('Europe/Berlin', undefined)).toBeUndefined();
  });
});

describe('出口坐标距离', () => {
  it('使用球面距离且同点为零', () => {
    const berlin = { latitude: 52.52, longitude: 13.405 };
    const frankfurt = { latitude: 50.1109, longitude: 8.6821 };
    expect(geoDistanceKm(berlin, berlin)).toBe(0);
    expect(geoDistanceKm(berlin, frankfurt)).toBeGreaterThan(400);
    expect(geoDistanceKm(berlin, frankfurt)).toBeLessThan(450);
  });
});
