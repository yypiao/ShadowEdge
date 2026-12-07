import { describe, expect, it } from 'vitest';
import { summarizeProxyUsage } from '../src/renderer/pages/proxy-usage.js';

const proxies = [
  { id: 'p1', label: '主出口' },
  { id: 'p2', label: '前置' },
  { id: 'p3', label: '备用出口' },
  { id: 'p4', label: '旧链路', upstreamId: 'p1' },
];

describe('代理线路使用关系', () => {
  it('汇总主备出口、前置链和旧版线路前置，并按环境去重', () => {
    const usage = summarizeProxyUsage([
      {
        name: '英国店铺', proxyId: 'p1', proxyUpstreamIds: ['p2'],
        backupProxyId: 'p3', backupProxyUpstreamIds: ['p2'],
      },
      { name: '已删除环境', deletedAt: '2026-12-07T08:00:00.000Z', proxyId: 'p1' },
      { name: '旧配置环境', proxyId: 'p1', proxyUpstreamId: 'p2' },
    ], proxies);

    expect(usage.get('p1')?.environmentNames).toEqual(['英国店铺', '旧配置环境']);
    expect(usage.get('p2')?.environmentNames).toEqual(['英国店铺', '旧配置环境']);
    expect(usage.get('p3')?.environmentNames).toEqual(['英国店铺']);
    expect(usage.get('p1')?.upstreamProxyLabels).toEqual(['旧链路']);
    expect(usage.get('p4')?.environmentNames).toEqual([]);
  });

  it('忽略已经不存在的线路引用', () => {
    const usage = summarizeProxyUsage([
      { name: '历史环境', proxyId: 'missing', proxyUpstreamIds: ['also-missing'] },
    ], proxies);

    expect(usage.size).toBe(4);
    expect([...usage.values()].every((item) => item.environmentNames.length === 0)).toBe(true);
  });
});
