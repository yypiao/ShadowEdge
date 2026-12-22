import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createConsoleLogger,
  ShadowEdgeError,
  type ProxyCredentialInput,
  type ProxyCheckMode,
  type ProxyHealth,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel } from '@shadowedge/kernel';
import { ProxyManager } from '@shadowedge/proxy';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

function proxyInput(id: string): ProxyCredentialInput {
  return {
    id,
    label: `proxy-${id}`,
    protocol: 'http',
    host: '127.0.0.1',
    port: 18080,
    username: 'ui-user',
    password: `secret-${id}`,
    tags: [],
  };
}

function health(proxyId: string, reachable = true): ProxyHealth {
  return {
    proxyId,
    checkedAt: '2026-12-04T00:00:00.000Z',
    reachable,
    exitIp: reachable ? '203.0.113.20' : undefined,
    error: reachable ? undefined : 'controlled unavailable',
  };
}

describe('代理全量检测编排', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let kernel: BrowserKernel;
  let proxies: ProxyRepository;
  let handlers: Handlers;
  let emitted: ProxyHealth[];
  let latencyEmitted: ProxyHealth[];
  let checks: Array<{
    proxyId: string; forceRefresh: boolean; upstreamId?: string; mode?: ProxyCheckMode;
  }>;

  beforeEach(async () => {
    vi.stubEnv('SHADOWEDGE_LOCAL_UPSTREAM', 'http://127.0.0.1:7897');
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-health-check-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('66'.repeat(32));
    proxies = new ProxyRepository(handle, crypto);
    kernel = new BrowserKernel({ drivers: [] });
    emitted = [];
    latencyEmitted = [];
    checks = [];
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'proxy-health-check' }),
      emit: (event, payload) => {
        if (event === 'proxy:health') emitted.push(payload);
        if (event === 'proxy:latency') latencyEmitted.push(payload);
      },
      profileRepo: new ProfileRepository(handle),
      groupRepo: new GroupRepository(handle),
      proxyRepo: proxies,
      accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo: new StorageStateRepository(handle, crypto),
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'runtime'), {}),
      kernel,
      profilesDir: join(dir, 'profiles'),
      probeProxyHealth: async (proxyId, forceRefresh, upstreamId, mode) => {
        checks.push({
          proxyId,
          forceRefresh,
          ...(upstreamId ? { upstreamId } : {}),
          ...(mode ? { mode } : {}),
        });
        if (proxyId === 'unreachable') {
          throw new ShadowEdgeError('E_PROXY_UNREACHABLE', '全部探测端点失败', { retryable: true });
        }
        if (proxyId === 'broken') {
          throw new ShadowEdgeError('E_PROXY_INVALID', '代理配置异常');
        }
        return health(proxyId);
      },
    });
    for (const id of ['ok', 'unreachable', 'broken', 'upstream', 'saved']) {
      await handlers['proxy:upsert'](proxyInput(id));
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('单条检测把不可达转换为明确的健康结果，供页面展示并重试', async () => {
    await expect(handlers['proxy:check']('unreachable')).resolves.toMatchObject({
      proxyId: 'unreachable',
      reachable: false,
      error: '全部探测端点失败',
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ proxyId: 'unreachable', reachable: false });
    expect(checks).toEqual([{ proxyId: 'unreachable', forceRefresh: true }]);
  });

  it('全量检测保持输入顺序，单条异常不会中断其它代理', async () => {
    const results = await handlers['proxy:checkMany']({
      proxyIds: ['ok', 'unreachable', 'broken', 'upstream'],
    });

    expect(results.map((result) => result.ok)).toEqual([true, true, false, true]);
    expect(results[0]).toMatchObject({ ok: true, value: { proxyId: 'ok', reachable: true } });
    expect(results[1]).toMatchObject({
      ok: true,
      value: { proxyId: 'unreachable', reachable: false },
    });
    expect(results[2]).toMatchObject({ ok: false, error: { code: 'E_PROXY_INVALID' } });
    expect(results[3]).toMatchObject({ ok: true, value: { proxyId: 'upstream' } });
    expect(checks.every((item) => item.forceRefresh)).toBe(true);
    expect(new Set(emitted.map((item) => item.proxyId)))
      .toEqual(new Set(['ok', 'unreachable', 'upstream']));

    await expect(handlers['proxy:checkMany']({ proxyIds: [''] }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
  });

  it('环境链路检测携带前置代理，且双跳结果不覆盖代理库独立状态', async () => {
    emitted.length = 0;
    await handlers['proxy:checkRoute']({ proxyId: 'ok', upstreamId: 'upstream' });
    expect(checks).toContainEqual({
      proxyId: 'ok', forceRefresh: true, upstreamId: 'upstream',
    });
    expect(emitted).toHaveLength(0);

    await handlers['proxy:checkRoute']({ proxyId: 'ok' });
    expect(emitted).toHaveLength(1);
    await expect(handlers['proxy:checkRoute']({ proxyId: 'ok', upstreamId: 'ok' }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
  });

  it('延迟检测传递独立模式，不发送不含风险画像的全局健康事件', async () => {
    await handlers['proxy:checkRoute']({ proxyId: 'ok', mode: 'latency' });
    expect(checks).toContainEqual({
      proxyId: 'ok', forceRefresh: true, mode: 'latency',
    });
    expect(emitted).toHaveLength(0);
    expect(latencyEmitted).toHaveLength(1);

    await expect(handlers['proxy:checkRoute']({ proxyId: 'unreachable', mode: 'latency' }))
      .resolves.toMatchObject({ proxyId: 'unreachable', reachable: false });
    expect(emitted).toHaveLength(0);
    expect(latencyEmitted).toHaveLength(2);
  });

  it('批量延迟检测使用 latency 模式并逐条发送独立事件', async () => {
    const results = await handlers['proxy:checkMany']({
      proxyIds: ['ok', 'unreachable'],
      mode: 'latency',
    });

    expect(results.every((result) => result.ok)).toBe(true);
    expect(checks).toEqual([
      { proxyId: 'ok', forceRefresh: true, mode: 'latency' },
      { proxyId: 'unreachable', forceRefresh: true, mode: 'latency' },
    ]);
    expect(emitted).toHaveLength(0);
    expect(latencyEmitted.map((item) => item.proxyId)).toEqual(['ok', 'unreachable']);
  });

  it('草稿检测不保存代理，未修改密码的已存代理沿用信封中的凭据', async () => {
    const managerCheck = vi.spyOn(ProxyManager.prototype, 'check')
      .mockImplementation(async (credential) => health(credential.id));

    const draft = proxyInput('draft-new');
    await expect(handlers['proxy:checkDraft'](draft)).resolves.toMatchObject({
      proxyId: 'draft-new', reachable: true,
    });
    expect(managerCheck).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'draft-new', host: '127.0.0.1', port: 18080 }),
      'secret-draft-new',
      expect.objectContaining({ fallbackUpstream: expect.anything() }),
    );
    expect(proxies.get('draft-new')).toBeUndefined();

    const saved = proxies.get('saved')!;
    await handlers['proxy:checkDraft']({ ...saved, password: undefined });
    expect(managerCheck).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'saved' }),
      'secret-saved',
      expect.anything(),
    );
    expect(proxies.get('saved')).toMatchObject({ id: 'saved' });
  });
});
