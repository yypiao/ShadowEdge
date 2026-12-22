import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createConsoleLogger,
  DIRECT_PROXY_ID,
  type ProxyCredentialInput,
  type ProxyHealth,
  type Uuid,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, getRow, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

interface ProbeCall {
  proxyId: Uuid;
  forceRefresh: boolean;
  selection?: Uuid | Uuid[];
}

interface ProfileChainRow {
  proxy_upstream_id: string | null;
  proxy_upstream_ids: string | null;
  backup_proxy_upstream_id: string | null;
  backup_proxy_upstream_ids: string | null;
}

function proxyInput(id: string): ProxyCredentialInput {
  return {
    id,
    label: id,
    protocol: 'http',
    host: '127.0.0.1',
    port: 18080,
    username: 'user',
    password: `secret-${id}`,
    tags: [],
  };
}

function healthy(proxyId: Uuid): ProxyHealth {
  return {
    proxyId,
    checkedAt: '2026-12-06T00:00:00.000Z',
    reachable: true,
    exitIp: '203.0.113.10',
  };
}

describe('环境多级代理链编排', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let kernel: BrowserKernel;
  let handlers: Handlers;
  let probes: ProbeCall[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-multi-hop-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('66'.repeat(32));
    kernel = new BrowserKernel({ drivers: [] });
    probes = [];
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'profile-multi-hop' }),
      emit: () => undefined,
      profileRepo: new ProfileRepository(handle),
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, crypto),
      accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: new StorageStateRepository(handle, crypto),
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'runtime'), {}),
      kernel,
      profilesDir: join(dir, 'profiles'),
      probeProxyHealth: async (proxyId, forceRefresh, selection) => {
        probes.push({ proxyId, forceRefresh, selection });
        return healthy(proxyId);
      },
    });
    for (const id of ['entry', 'middle', 'exit', 'backup-entry', 'backup-exit']) {
      await handlers['proxy:upsert'](proxyInput(id));
    }
  });

  afterEach(async () => {
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const createProfile = async () => handlers['profile:create']({
    name: 'multi-hop',
    fingerprintSeed: 'multi-hop-seed',
    proxyId: 'exit',
    proxyUpstreamIds: ['entry', 'middle'],
    backupProxyId: 'backup-exit',
    backupProxyUpstreamIds: ['backup-entry'],
  });

  it('创建、重排和清空时持久化完整顺序，并同步旧版单前置字段', async () => {
    const created = await createProfile();
    expect(created.proxyUpstreamIds).toEqual(['entry', 'middle']);
    expect(created.proxyUpstreamId).toBe('middle');
    expect(created.backupProxyUpstreamIds).toEqual(['backup-entry']);
    expect(created.backupProxyUpstreamId).toBe('backup-entry');

    const row = getRow<ProfileChainRow>(
      handle.db,
      'SELECT proxy_upstream_id, proxy_upstream_ids, backup_proxy_upstream_id, backup_proxy_upstream_ids FROM profiles WHERE id = ?',
      created.id,
    );
    expect(row).toMatchObject({
      proxy_upstream_id: 'middle',
      backup_proxy_upstream_id: 'backup-entry',
    });
    expect(JSON.parse(row?.proxy_upstream_ids ?? '[]')).toEqual(['entry', 'middle']);
    expect(JSON.parse(row?.backup_proxy_upstream_ids ?? '[]')).toEqual(['backup-entry']);

    const reordered = await handlers['profile:update']({
      id: created.id,
      patch: { proxyUpstreamIds: ['middle', 'entry'] },
    });
    expect(reordered.proxyUpstreamIds).toEqual(['middle', 'entry']);
    expect(reordered.proxyUpstreamId).toBe('entry');

    const cleared = await handlers['profile:update']({
      id: created.id,
      patch: { proxyUpstreamIds: [] },
    });
    expect(cleared.proxyUpstreamIds).toEqual([]);
    expect(cleared.proxyUpstreamId).toBeUndefined();
    expect(cleared.backupProxyUpstreamIds).toEqual(['backup-entry']);

    const legacy = await handlers['profile:update']({
      id: created.id,
      patch: { proxyUpstreamId: 'entry' },
    });
    expect(legacy.proxyUpstreamIds).toEqual(['entry']);
    expect(legacy.proxyUpstreamId).toBe('entry');

    const unchanged = await handlers['profile:update']({
      id: created.id,
      patch: { proxyUpstreamIds: undefined },
    });
    expect(unchanged.proxyUpstreamIds).toEqual(['entry']);

    const legacyClear = await handlers['profile:update']({
      id: created.id,
      patch: { proxyUpstreamId: undefined },
    });
    expect(legacyClear.proxyUpstreamIds).toEqual([]);

    await handlers['profile:update']({
      id: created.id,
      patch: { proxyUpstreamIds: ['entry'] },
    });
    const direct = await handlers['profile:update']({
      id: created.id,
      patch: { proxyId: DIRECT_PROXY_ID },
    });
    expect(direct.proxyId).toBeUndefined();
    expect(direct.proxyUpstreamIds).toEqual([]);
    expect(direct.proxyUpstreamId).toBeUndefined();

    const noBackup = await handlers['profile:update']({
      id: created.id,
      patch: { backupProxyId: '' },
    });
    expect(noBackup.backupProxyId).toBeUndefined();
    expect(noBackup.backupProxyUpstreamIds).toEqual([]);
    expect(noBackup.backupProxyUpstreamId).toBeUndefined();
  });

  it('拒绝重复、缺失、出口自引用和超长链，且失败不覆盖原配置', async () => {
    const created = await createProfile();
    const update = (patch: Parameters<Handlers['profile:update']>[0]['patch']) =>
      handlers['profile:update']({ id: created.id, patch });

    await expect(update({ proxyUpstreamIds: ['entry', 'entry'] }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    await expect(update({ proxyUpstreamIds: ['missing'] }))
      .rejects.toMatchObject({ code: 'E_PROXY_NOT_FOUND' });
    await expect(update({ proxyUpstreamIds: ['exit'] }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    await expect(update({ proxyUpstreamIds: Array.from({ length: 8 }, (_, i) => `hop-${i}`) }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });

    await expect(handlers['profile:get'](created.id)).resolves.toMatchObject({
      proxyUpstreamIds: ['entry', 'middle'],
      proxyUpstreamId: 'middle',
    });
  });

  it('删除代理时从完整主备链移除目标节点，检测结果按节点顺序返回', async () => {
    const created = await createProfile();

    await handlers['proxy:checkRoute']({
      proxyId: 'exit',
      upstreamIds: ['entry', 'middle'],
    });
    expect(probes).toContainEqual({
      proxyId: 'exit',
      forceRefresh: true,
      selection: ['entry', 'middle'],
    });

    const chain = await handlers['profile:checkProxyChain'](created.id);
    expect(chain.primaryUpstreams?.map((item) => item.proxyId)).toEqual(['entry', 'middle']);
    expect(chain.backupUpstreams?.map((item) => item.proxyId)).toEqual(['backup-entry']);
    expect(chain.primaryUpstream?.proxyId).toBe('middle');
    expect(chain.backupUpstream?.proxyId).toBe('backup-entry');

    await handlers['proxy:delete']('middle');
    await handlers['proxy:delete']('backup-entry');
    await expect(handlers['profile:get'](created.id)).resolves.toMatchObject({
      proxyUpstreamIds: ['entry'],
      proxyUpstreamId: 'entry',
      backupProxyUpstreamIds: [],
      backupProxyUpstreamId: undefined,
    });

    await handlers['proxy:delete']('entry');
    await expect(handlers['profile:get'](created.id)).resolves.toMatchObject({
      proxyUpstreamIds: [],
      proxyUpstreamId: undefined,
    });
    await expect(handlers['proxy:list']()).resolves.not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'entry' })]),
    );
  });
});
