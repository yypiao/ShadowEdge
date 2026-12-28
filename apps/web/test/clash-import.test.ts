import { describe, expect, it } from 'vitest';
import type { ClashVergeNode, CloudProxy } from '@shadowedge/core';
import {
  dedupeClashNodes,
  findDuplicateCloudProxies,
  findExistingClashProxy,
  planClashBatchImport,
} from '../src/lib/clash-import.js';

function makeProxy(overrides: Partial<CloudProxy> & { id: string }): CloudProxy {
  return {
    ownerType: 'personal',
    ownerId: 'owner-1',
    label: 'Clash · HK-01',
    protocol: 'http',
    host: '127.0.0.1',
    port: 0,
    hasSecret: true,
    source: 'byo',
    secretVisible: true,
    provider: 'clash-verge',
    externalRef: 'HK-01',
    tags: ['clash-verge'],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('clash-import helpers', () => {
  it('dedupeClashNodes removes duplicate and blank names while preserving order', () => {
    const nodes: ClashVergeNode[] = [
      { name: 'HK-01', type: 'ss' },
      { name: ' HK-01 ', type: 'vmess' },
      { name: '   ', type: 'trojan' },
      { name: 'JP-02', type: 'trojan' },
    ];
    expect(dedupeClashNodes(nodes)).toEqual([
      { name: 'HK-01', type: 'ss' },
      { name: 'JP-02', type: 'trojan' },
    ]);
  });

  it('findExistingClashProxy prefers hasSecret and latest updatedAt', () => {
    const proxies = [
      makeProxy({ id: 'p-old-no-secret', hasSecret: false, updatedAt: '2026-01-05T00:00:00Z' }),
      makeProxy({ id: 'p-older-secret', hasSecret: true, updatedAt: '2026-01-02T00:00:00Z' }),
      makeProxy({ id: 'p-latest-secret', hasSecret: true, updatedAt: '2026-01-04T00:00:00Z' }),
    ];
    expect(findExistingClashProxy(proxies, ' HK-01 ')?.id).toBe('p-latest-secret');
  });

  it('planClashBatchImport skips synced nodes when skipSynced is true and updates unsynced ones', () => {
    const selected: ClashVergeNode[] = [
      { name: 'HK-01', type: 'ss' },
      { name: 'HK-01', type: 'ss' },
      { name: 'JP-02', type: 'trojan' },
      { name: 'US-03', type: 'vless' },
    ];
    const existing = [
      makeProxy({ id: 'p-hk', externalRef: 'HK-01', label: '香港主线', hasSecret: true }),
      makeProxy({ id: 'p-jp', externalRef: 'JP-02', label: '日本备线', hasSecret: false }),
    ];

    const planSkip = planClashBatchImport(selected, existing, { skipSynced: true });
    expect(planSkip.skipped.map((n) => n.name)).toEqual(['HK-01']);
    expect(planSkip.toSync).toEqual([
      { node: { name: 'JP-02', type: 'trojan' }, existingProxyId: 'p-jp', label: '日本备线', isUpdate: true },
      { node: { name: 'US-03', type: 'vless' }, existingProxyId: undefined, label: 'Clash · US-03', isUpdate: false },
    ]);

    const planOverwrite = planClashBatchImport(selected, existing, { skipSynced: false });
    expect(planOverwrite.skipped).toEqual([]);
    expect(planOverwrite.toSync[0]).toEqual({
      node: { name: 'HK-01', type: 'ss' },
      existingProxyId: 'p-hk',
      label: '香港主线',
      isUpdate: true,
    });
  });

  it('findDuplicateCloudProxies keeps bound/synced/latest proxies and never deletes bound or managed proxies', () => {
    const proxies = [
      makeProxy({ id: 'hk-dup-old', externalRef: 'HK-01', hasSecret: false, updatedAt: '2026-01-01T00:00:00Z' }),
      makeProxy({ id: 'hk-bound', externalRef: 'HK-01', hasSecret: false, updatedAt: '2026-01-02T00:00:00Z' }),
      makeProxy({ id: 'hk-dup-new', externalRef: 'HK-01', hasSecret: true, updatedAt: '2026-01-03T00:00:00Z' }),
      makeProxy({
        id: 'manual-1',
        provider: 'manual',
        externalRef: undefined,
        host: '1.2.3.4',
        port: 8080,
        username: 'u1',
        updatedAt: '2026-01-01T00:00:00Z',
      }),
      makeProxy({
        id: 'manual-2',
        provider: 'manual',
        externalRef: undefined,
        host: '1.2.3.4',
        port: 8080,
        username: 'u1',
        updatedAt: '2026-01-05T00:00:00Z',
      }),
      makeProxy({
        id: 'managed-1',
        source: 'managed',
        provider: 'manual',
        externalRef: undefined,
        host: '5.6.7.8',
        port: 9000,
      }),
      makeProxy({
        id: 'managed-2',
        source: 'managed',
        provider: 'manual',
        externalRef: undefined,
        host: '5.6.7.8',
        port: 9000,
      }),
    ];

    const bound = new Set(['hk-bound']);

    const clashOnly = findDuplicateCloudProxies(proxies, bound, { clashOnly: true });
    expect(clashOnly.groups).toHaveLength(1);
    expect(clashOnly.groups[0]?.keep.id).toBe('hk-bound');
    expect(clashOnly.duplicateIds.sort()).toEqual(['hk-dup-new', 'hk-dup-old']);

    const all = findDuplicateCloudProxies(proxies, bound);
    expect(all.groups).toHaveLength(2);
    expect(all.duplicateIds.sort()).toEqual(['hk-dup-new', 'hk-dup-old', 'manual-1']);
  });
});
