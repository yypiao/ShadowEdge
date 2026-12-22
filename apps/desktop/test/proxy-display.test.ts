import { describe, expect, it } from 'vitest';
import { LOCAL_BACKUP_PROXY_ID, type ProxyCredential, type ProxyHealth } from '@shadowedge/core';
import {
  localProxyRouteLabel, proxyLatencyLabel, proxyOptionLabel, proxyRouteLabel,
} from '../src/renderer/components/proxy-display.js';

function proxy(id: string, label: string): ProxyCredential {
  return {
    id, orgId: 'local', label, protocol: 'http', host: `${id}.example`, port: 8080, tags: [],
  };
}

describe('固定代理链路展示', () => {
  const local = proxy('local', '本地代理');
  const primary = proxy('primary', '德国静态');
  const backup = proxy('backup', '美国静态');
  const proxies = [local, primary, backup];

  it('代理库下拉只显示出口节点，不把其他环境的前置绑定到节点', () => {
    expect(proxyOptionLabel(primary, false)).toBe('德国静态 · primary.example:8080');
    expect(proxyOptionLabel(backup, true)).toBe('美国静态 · http://backup.example:8080');
  });

  it('环境链路按环境主前置展示出口，缺失前置代理时明确报警', () => {
    expect(proxyRouteLabel(primary, proxies, local.id)).toBe('德国静态 · 本地代理 → pr***.example:8080');
    expect(proxyRouteLabel(primary, proxies)).toBe('德国静态 · pr***.example:8080');
    expect(proxyRouteLabel(primary, [], local.id)).toBe('德国静态 · 前置代理不可用 → pr***.example:8080');
    expect(proxyRouteLabel(primary, [], LOCAL_BACKUP_PROXY_ID)).toBe('德国静态 · 本地代理 → pr***.example:8080');
  });

  it('Clash 出口或前置参与双跳时仍展示完整链路', () => {
    const clash: ProxyCredential = {
      ...proxy('clash', 'Clash · 日本 AWS'), provider: 'clash-verge', externalRef: '日本 AWS',
      host: '127.0.0.1', port: 0, tags: ['clash-verge', 'ss'],
    };
    expect(proxyRouteLabel(primary, [clash], clash.id)).toBe('德国静态 · Clash · 日本 AWS → pr***.example:8080');
    expect(proxyRouteLabel(clash, [primary], primary.id)).toBe('德国静态 → 日本 AWS · Clash Verge 独立节点');
  });

  it('内置本地代理作为主备出口时展示各自前置', () => {
    expect(localProxyRouteLabel(proxies)).toBe('本地代理 · 系统自动发现');
    expect(localProxyRouteLabel(proxies, primary.id)).toBe('本地代理 · 德国静态 → 系统自动发现');
    expect(localProxyRouteLabel([], primary.id)).toBe('本地代理 · 前置代理不可用 → 系统自动发现');
  });
});

describe('代理延迟文案', () => {
  const base: ProxyHealth = {
    proxyId: 'px1', checkedAt: '2026-12-22T00:00:00.000Z', reachable: true,
  };

  it('成功、超时和缺少延迟时使用统一格式', () => {
    expect(proxyLatencyLabel({ ...base, latencyMs: 95.6 })).toBe('延迟 96 ms');
    expect(proxyLatencyLabel({ ...base, reachable: false, latencyMs: 12004 })).toBe('超时 12004 ms');
    expect(proxyLatencyLabel({ ...base, reachable: false })).toBe('超时');
    expect(proxyLatencyLabel(base)).toBe('延迟未知');
    expect(proxyLatencyLabel(undefined)).toBeUndefined();
  });
});
