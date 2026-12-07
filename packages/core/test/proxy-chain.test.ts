import { describe, expect, it } from 'vitest';
import {
  backupUpstreamFields,
  compatUpstreamSelection,
  DIRECT_PROXY_ID,
  getBackupUpstreamIds,
  getProfileUpstreamIds,
  MAX_PROXY_CHAIN_NODES,
  normalizeUpstreamIds,
  selectedUpstreamIds,
  upstreamFields,
} from '../src/index.js';

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('预期操作抛错，但实际成功');
}

describe('环境多级代理链', () => {
  it('优先读取完整数组，并从旧版单前置字段迁移', () => {
    expect(getProfileUpstreamIds({ proxyUpstreamIds: ['entry', 'middle'], proxyUpstreamId: 'legacy' }))
      .toEqual(['entry', 'middle']);
    expect(getProfileUpstreamIds({ proxyUpstreamId: 'legacy' })).toEqual(['legacy']);
    expect(getProfileUpstreamIds({ proxyUpstreamIds: [], proxyUpstreamId: 'legacy' })).toEqual([]);
    expect(getBackupUpstreamIds({ backupProxyUpstreamId: 'backup-legacy' })).toEqual(['backup-legacy']);
  });

  it('规范化空值、旧字符串和数组，并拒绝直连哨兵与重复节点', () => {
    expect(normalizeUpstreamIds(undefined)).toEqual([]);
    expect(normalizeUpstreamIds(null)).toEqual([]);
    expect(normalizeUpstreamIds('entry')).toEqual(['entry']);
    expect(normalizeUpstreamIds(['entry', 'middle'])).toEqual(['entry', 'middle']);
    expect(thrownBy(() => normalizeUpstreamIds(['entry', 'entry']))).toMatchObject({
      code: 'E_PROXY_INVALID',
    });
    expect(thrownBy(() => normalizeUpstreamIds([DIRECT_PROXY_ID]))).toMatchObject({
      code: 'E_PROXY_INVALID',
    });
    expect(thrownBy(() => normalizeUpstreamIds({ id: 'entry' }))).toMatchObject({
      code: 'E_PROXY_INVALID',
    });
  });

  it('限制前置数量，使前置与出口合计不超过 8 个节点', () => {
    const maxUpstreams = MAX_PROXY_CHAIN_NODES - 1;
    const ids = Array.from({ length: maxUpstreams }, (_, index) => `hop-${index}`);
    expect(normalizeUpstreamIds(ids)).toHaveLength(maxUpstreams);
    expect(thrownBy(() => normalizeUpstreamIds([...ids, 'overflow']))).toMatchObject({
      code: 'E_PROXY_INVALID',
    });
  });

  it('同时生成新数组和兼容旧消费者的末尾节点字段', () => {
    expect(upstreamFields(['entry', 'near-exit'])).toEqual({
      proxyUpstreamIds: ['entry', 'near-exit'],
      proxyUpstreamId: 'near-exit',
    });
    expect(backupUpstreamFields([])).toEqual({
      backupProxyUpstreamIds: [],
      backupProxyUpstreamId: undefined,
    });
  });

  it('数组显式优先于旧字段，旧探针只在多跳时接收数组', () => {
    expect(selectedUpstreamIds({ proxyUpstreamIds: [], proxyUpstreamId: 'legacy' })).toEqual([]);
    expect(selectedUpstreamIds({ proxyUpstreamId: 'legacy' })).toEqual(['legacy']);
    expect(compatUpstreamSelection([])).toBeUndefined();
    expect(compatUpstreamSelection(['only'])).toBe('only');
    expect(compatUpstreamSelection(['entry', 'exit-front'])).toEqual(['entry', 'exit-front']);
  });
});
