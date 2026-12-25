import { describe, expect, it } from 'vitest';
import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import {
  filterProxies,
  parseProxySourceFilter,
  parseProxyStatusFilter,
  proxySource,
  proxySourceLabel,
  type ProxyFilters,
} from '../src/renderer/pages/proxy-filters.js';

function proxy(id: string, label: string, host: string, tags: string[] = []): ProxyCredential {
  return {
    id, orgId: 'local', label, host, port: 8080, protocol: 'http', tags,
  };
}

function health(proxyId: string, reachable: boolean): ProxyHealth {
  return { proxyId, checkedAt: '2026-12-07T08:00:00.000Z', reachable };
}

const proxies = [
  proxy('us-1', '美国住宅-01', '10.0.0.1', ['美区', '住宅']),
  proxy('jp-1', '日本机房', '10.0.0.2', ['日区']),
  proxy('eu-1', '欧洲静态', '10.0.0.3'),
];

describe('代理线路筛选', () => {
  it('按名称、主机、IP:端口、出口 IP、协议和节点引用搜索，忽略首尾空格与大小写', () => {
    const byLabel = filterProxies(proxies, {}, { keyword: ' 日本 ', status: 'all' });
    expect(byLabel.map((item) => item.id)).toEqual(['jp-1']);

    const byHost = filterProxies(proxies, {}, { keyword: '10.0.0.3', status: 'all' });
    expect(byHost.map((item) => item.id)).toEqual(['eu-1']);

    const byEndpoint = filterProxies(proxies, {}, { keyword: '10.0.0.3:8080', status: 'all' });
    expect(byEndpoint.map((item) => item.id)).toEqual(['eu-1']);

    const byUrl = filterProxies(proxies, {}, { keyword: 'http://10.0.0.2:8080', status: 'all' });
    expect(byUrl.map((item) => item.id)).toEqual(['jp-1']);

    const byExitIp = filterProxies(proxies, {
      'us-1': { ...health('us-1', true), exitIp: '203.0.113.8' },
    }, { keyword: '203.0.113', status: 'all' });
    expect(byExitIp.map((item) => item.id)).toEqual(['us-1']);

    const byProtocol = filterProxies(proxies, {}, { keyword: 'HTTP', status: 'all' });
    expect(byProtocol).toHaveLength(3);

    const byPort = filterProxies(proxies, {}, { keyword: '8080', status: 'all' });
    expect(byPort).toHaveLength(3);

    const clash = { ...proxy('clash-1', 'Clash', '127.0.0.1'), externalRef: 'Tokyo-01' };
    const byNodeRef = filterProxies([clash], {}, { keyword: 'tokyo', status: 'all' });
    expect(byNodeRef.map((item) => item.id)).toEqual(['clash-1']);
  });

  it('IPv6 主机同时支持带括号和不带括号的 IP:端口检索', () => {
    const ipv6 = { ...proxy('ipv6-1', 'IPv6', '2001:db8::1'), port: 1080 };
    expect(filterProxies([ipv6], {}, { keyword: '2001:db8::1:1080', status: 'all' }).map((item) => item.id))
      .toEqual(['ipv6-1']);
    expect(filterProxies([ipv6], {}, { keyword: '[2001:db8::1]:1080', status: 'all' }).map((item) => item.id))
      .toEqual(['ipv6-1']);
  });

  it('按最近一次检测结果筛选，没有健康记录的线路归为尚未检测', () => {
    const healthById = {
      'us-1': health('us-1', true),
      'jp-1': health('jp-1', false),
    };
    const apply = (status: ProxyFilters['status']) =>
      filterProxies(proxies, healthById, { keyword: '', status }).map((item) => item.id);

    expect(apply('healthy')).toEqual(['us-1']);
    expect(apply('unavailable')).toEqual(['jp-1']);
    expect(apply('unchecked')).toEqual(['eu-1']);
    expect(apply('all')).toEqual(['us-1', 'jp-1', 'eu-1']);
  });

  it('关键词和状态组合，无匹配时返回空数组且不修改原列表', () => {
    const result = filterProxies(proxies, { 'us-1': health('us-1', true) }, {
      keyword: '日本', status: 'healthy',
    });
    expect(result).toEqual([]);
    expect(proxies).toHaveLength(3);
  });

  it('可按绑定环境名称搜到线路', () => {
    const usage = new Map([
      ['us-1', { environmentNames: ['英国POP'] }],
      ['jp-1', { environmentNames: ['日本TikTok'] }],
    ]);
    const result = filterProxies(proxies, {}, { keyword: '英国pop', status: 'all' }, usage);
    expect(result.map((item) => item.id)).toEqual(['us-1']);
  });

  it('非法状态值回退为全部，避免异常下拉值隐藏全部线路', () => {
    expect(parseProxyStatusFilter('healthy')).toBe('healthy');
    expect(parseProxyStatusFilter('unavailable')).toBe('unavailable');
    expect(parseProxyStatusFilter('unchecked')).toBe('unchecked');
    expect(parseProxyStatusFilter('unexpected')).toBe('all');
  });

  it('按来源区分本地 Clash 与手动配置，并支持来源与名称/文件名组合搜索', () => {
    const clashA: ProxyCredential = {
      ...proxy('clash-a', 'Clash · 香港-01', '127.0.0.1', ['clash-verge', 'vmess']),
      port: 0,
      provider: 'clash-verge',
      externalRef: '香港-01',
    };
    const clashB: ProxyCredential = {
      ...proxy('clash-b', 'Clash · 东京-02', '127.0.0.1', ['clash-verge', 'ss']),
      port: 0,
      provider: 'clash-verge',
      externalRef: '东京-02',
    };
    const manualExplicit: ProxyCredential = {
      ...proxy('manual-1', '自建美区.yaml', '10.0.0.9', ['自建']),
      provider: 'manual',
    };
    const manualLegacy = proxy('manual-2', '旧版手动代理', '10.0.0.10');
    const mixed = [clashA, clashB, manualExplicit, manualLegacy];

    expect(proxySource(clashA)).toBe('clash-verge');
    expect(proxySource(manualExplicit)).toBe('manual');
    expect(proxySource(manualLegacy)).toBe('manual');
    expect(proxySourceLabel(clashA)).toBe('本地 Clash');
    expect(proxySourceLabel(manualLegacy)).toBe('手动配置');

    expect(parseProxySourceFilter('clash-verge')).toBe('clash-verge');
    expect(parseProxySourceFilter('manual')).toBe('manual');
    expect(parseProxySourceFilter('other')).toBe('all');

    expect(filterProxies(mixed, {}, { keyword: '', status: 'all', source: 'clash-verge' }).map((item) => item.id))
      .toEqual(['clash-a', 'clash-b']);
    expect(filterProxies(mixed, {}, { keyword: '', status: 'all', source: 'manual' }).map((item) => item.id))
      .toEqual(['manual-1', 'manual-2']);
    expect(filterProxies(mixed, {}, { keyword: '东京', status: 'all', source: 'clash-verge' }).map((item) => item.id))
      .toEqual(['clash-b']);
    expect(filterProxies(mixed, {}, { keyword: 'clash-verge.yaml', status: 'all' }).map((item) => item.id))
      .toEqual(['clash-a', 'clash-b']);
    expect(filterProxies(mixed, {}, { keyword: '自建美区.yaml', status: 'all', source: 'manual' }).map((item) => item.id))
      .toEqual(['manual-1']);
  });
});
