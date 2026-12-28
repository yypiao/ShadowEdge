import { describe, expect, it } from 'vitest';
import { classifyProxyCategory, groupProxiesByCategory } from '../src/lib/proxy-groups.js';

describe('proxy-groups', () => {
  it('classifies proxies into purchased, byo, and imported categories', () => {
    expect(classifyProxyCategory({ source: 'managed', provider: 'manual' })).toBe('purchased');
    expect(classifyProxyCategory({ source: 'managed', provider: 'clash-verge' })).toBe('purchased');
    expect(classifyProxyCategory({ source: 'byo', provider: 'manual' })).toBe('byo');
    expect(classifyProxyCategory({ source: 'byo', provider: 'clash-verge' })).toBe('imported');
  });

  it('groups items in purchased -> byo -> imported order', () => {
    const items = [
      { id: 'c1', px: { source: 'byo' as const, provider: 'clash-verge' as const } },
      { id: 'm1', px: { source: 'byo' as const, provider: 'manual' as const } },
      { id: 'p1', px: { source: 'managed' as const, provider: 'manual' as const } },
      { id: 'c2', px: { source: 'byo' as const, provider: 'clash-verge' as const } },
    ];
    const groups = groupProxiesByCategory(items);
    expect(groups.map((g) => g.key)).toEqual(['purchased', 'byo', 'imported']);
    expect(groups.map((g) => g.title)).toEqual(['购买的', '自有的', '导入的']);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(['p1']);
    expect(groups[1]?.items.map((i) => i.id)).toEqual(['m1']);
    expect(groups[2]?.items.map((i) => i.id)).toEqual(['c1', 'c2']);
  });
});
