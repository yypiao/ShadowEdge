import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConsoleLogger, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { ProxyManager } from '@shadowedge/proxy';
import { createHandlers, resolveDesktopProxy, type HandlerDeps, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('Clash Verge 节点选择与桌面路由', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let proxies: ProxyRepository;
  let kernel: BrowserKernel;
  let deps: HandlerDeps;
  let handlers: Handlers;
  let acquired: string[];
  let releases: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-clash-verge-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('59'.repeat(32));
    proxies = new ProxyRepository(handle, crypto);
    acquired = [];
    releases = 0;
    const mihomoRoutes = {
      listNodes: async () => [
        { name: '美国洛杉矶', type: 'vless' },
        { name: '日本 AWS', type: 'ss' },
      ],
      acquire: async (nodeName: string) => {
        acquired.push(nodeName);
        let released = false;
        return {
          endpoint: { protocol: 'http' as const, host: '127.0.0.1' as const, port: 19001 },
          release: async () => {
            if (released) return;
            released = true;
            releases += 1;
          },
        };
      },
    };
    const driver: KernelDriver = {
      name: 'test', launch: async ({ profile }) => ({
        profileId: profile.id, startedAt: new Date().toISOString(),
        onExit: () => undefined, close: async () => undefined,
      }),
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    deps = {
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'clash-verge' }), emit: () => undefined,
      profileRepo: new ProfileRepository(handle), groupRepo: new GroupRepository(handle), proxyRepo: proxies,
      accountRepo: new AccountRepository(handle, crypto), rpaRepo: new RpaRepository(handle),
      storageStateRepo: new StorageStateRepository(handle, crypto), audit: new AuditLog(handle),
      sessions: new SessionRepository(handle), kernelRuntime: new KernelRuntimeService(join(dir, 'runtime'), {}),
      kernel, profilesDir: join(dir, 'profiles'), mihomoRoutes,
    };
    handlers = createHandlers(deps);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('只保存稳定节点引用，重复选择幂等且普通代理字段保持兼容', async () => {
    expect(await handlers['clashVerge:listNodes'](undefined)).toHaveLength(2);
    const selected = await handlers['clashVerge:selectNode']('美国洛杉矶');
    const again = await handlers['clashVerge:selectNode']('美国洛杉矶');
    expect(again.id).toBe(selected.id);
    expect(selected).toMatchObject({
      provider: 'clash-verge', externalRef: '美国洛杉矶', host: '127.0.0.1', port: 0,
    });
    expect(await handlers['proxy:list'](undefined)).toEqual([selected]);
    expect(proxies.get(selected.id)).toMatchObject({ externalRef: '美国洛杉矶', provider: 'clash-verge' });
    expect(handle.db.prepare('SELECT provider, external_ref FROM proxies WHERE id = ?').get(selected.id))
      .toEqual({ provider: 'clash-verge', external_ref: '美国洛杉矶' });
    expect(JSON.stringify(selected)).not.toContain('uuid');
    expect(JSON.stringify(selected)).not.toContain('password');
  });

  it('内核获得独立端点与租约，不叠加本地中转或泄露订阅凭据', async () => {
    const selected = await handlers['clashVerge:selectNode']('日本 AWS');
    const resolved = await resolveDesktopProxy(deps, selected.id);
    expect(resolved).toMatchObject({ protocol: 'http', host: '127.0.0.1', port: 19001 });
    expect(resolved.upstream).toBeUndefined();
    expect(resolved.fallbackUpstream).toBeUndefined();
    expect(resolved.password).toBeUndefined();
    expect(acquired).toEqual(['日本 AWS']);
    await resolved.release?.();
    await resolved.release?.();
    expect(releases).toBe(1);
  });

  it('健康检查使用临时租约并保证释放，运行凭据不污染持久化虚拟端点', async () => {
    const selected = await handlers['clashVerge:selectNode']('美国洛杉矶');
    const check = vi.spyOn(ProxyManager.prototype, 'check').mockImplementation(async (credential) => ({
      proxyId: credential.id, checkedAt: new Date().toISOString(), reachable: true, exitIp: '203.0.113.8',
    }));
    await expect(handlers['proxy:check'](selected.id)).resolves.toMatchObject({ reachable: true });
    expect(check).toHaveBeenCalledWith(expect.objectContaining({
      id: selected.id, host: '127.0.0.1', port: 19001, provider: 'clash-verge',
    }), undefined, { upstream: undefined });
    expect(check.mock.calls[0]?.[2]).toEqual({ upstream: undefined });
    expect(acquired).toEqual(['美国洛杉矶']);
    expect(releases).toBe(1);
    expect(proxies.get(selected.id)?.port).toBe(0);
  });

  it('Clash 出口与 Clash 前置分别持有独立线路租约并成对释放', async () => {
    const exit = await handlers['clashVerge:selectNode']('美国洛杉矶');
    const upstream = await handlers['clashVerge:selectNode']('日本 AWS');
    const resolved = await resolveDesktopProxy(deps, exit.id, upstream.id);
    expect(resolved).toMatchObject({
      protocol: 'http', host: '127.0.0.1', port: 19001,
      upstream: { protocol: 'http', host: '127.0.0.1', port: 19001 },
    });
    expect(resolved.fallbackUpstream).toBeUndefined();
    expect(acquired).toEqual(['美国洛杉矶', '日本 AWS']);
    await resolved.release?.();
    await resolved.release?.();
    expect(releases).toBe(2);
  });

  it('环境保存 Clash 前置后，健康检查使用完整双跳并释放前置线路', async () => {
    await handlers['proxy:upsert']({
      id: 'ordinary', orgId: 'local', label: 'ordinary', protocol: 'http',
      host: '10.0.0.1', port: 8101, username: 'ordinary-user', password: 'ordinary-secret', tags: [],
    });
    const upstream = await handlers['clashVerge:selectNode']('日本 AWS');
    const check = vi.spyOn(ProxyManager.prototype, 'check').mockImplementation(async (credential) => ({
      proxyId: credential.id, checkedAt: new Date().toISOString(), reachable: true, exitIp: '203.0.113.8',
    }));
    const profile = await handlers['profile:create']({
      name: 'clash-upstream', fingerprintSeed: 'clash-upstream',
      proxyId: 'ordinary', proxyUpstreamId: upstream.id,
    });
    expect(profile.proxyUpstreamId).toBe(upstream.id);

    check.mockClear();
    acquired = [];
    releases = 0;
    const chain = await handlers['profile:checkProxyChain'](profile.id);
    expect(chain.primaryUpstream?.proxyId).toBe(upstream.id);
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ordinary', host: '10.0.0.1', port: 8101 }),
      'ordinary-secret',
      {
        upstream: { protocol: 'http', host: '127.0.0.1', port: 19001 },
        fallbackUpstream: undefined,
      },
    );
    expect(acquired).toEqual(['日本 AWS', '日本 AWS']);
    expect(releases).toBe(2);
  });

  it('内置本地代理可作为主出口或前置解析，不查询凭据且支持独立链路', async () => {
    await handlers['proxy:upsert']({
      id: 'local-upstream', orgId: 'local', label: 'local-upstream', protocol: 'http',
      host: '127.0.0.1', port: 7100, username: 'upstream-user', password: 'upstream-secret', tags: [],
    });
    const lookup = vi.spyOn(proxies, 'get');
    const resolved = await resolveDesktopProxy(deps, LOCAL_BACKUP_PROXY_ID, 'local-upstream');
    expect(resolved).toMatchObject({
      protocol: 'http', host: '127.0.0.1',
      upstream: {
        protocol: 'http', host: '127.0.0.1', port: 7100,
        username: 'upstream-user', password: 'upstream-secret',
      },
    });
    expect(resolved.fallbackUpstream).toBeUndefined();
    expect(resolved.release).toBeUndefined();
    expect(lookup).not.toHaveBeenCalledWith(LOCAL_BACKUP_PROXY_ID);

    await handlers['proxy:upsert']({
      id: 'local-exit', orgId: 'local', label: 'local-exit', protocol: 'http',
      host: '10.0.0.2', port: 8102, password: 'exit-secret', tags: [],
    });
    lookup.mockClear();
    const withLocalUpstream = await resolveDesktopProxy(deps, 'local-exit', LOCAL_BACKUP_PROXY_ID);
    expect(withLocalUpstream).toMatchObject({
      host: '10.0.0.2', port: 8102,
      upstream: { protocol: 'http', host: '127.0.0.1' },
    });
    expect(withLocalUpstream.fallbackUpstream).toBeUndefined();
    expect(lookup).not.toHaveBeenCalledWith(LOCAL_BACKUP_PROXY_ID);
  });

  it('同一代理库中的主备出口可分别解析环境前置与独立凭据', async () => {
    for (const item of [
      { id: 'primary', host: '10.0.0.1', port: 8101, password: 'primary-secret' },
      { id: 'backup', host: '10.0.0.2', port: 8102, password: 'backup-secret' },
      { id: 'primary-upstream', host: '127.0.0.1', port: 7101, password: 'primary-upstream-secret' },
      { id: 'backup-upstream', host: '127.0.0.1', port: 7102, password: 'backup-upstream-secret' },
    ]) {
      await handlers['proxy:upsert']({
        id: item.id, orgId: 'local', label: item.id, protocol: 'http', host: item.host,
        port: item.port, username: `${item.id}-user`, password: item.password, tags: [],
      });
    }

    const primary = await resolveDesktopProxy(deps, 'primary', 'primary-upstream');
    const backup = await resolveDesktopProxy(deps, 'backup', 'backup-upstream');
    expect(primary).toMatchObject({
      host: '10.0.0.1', port: 8101, password: 'primary-secret',
      upstream: { host: '127.0.0.1', port: 7101, password: 'primary-upstream-secret' },
    });
    expect(backup).toMatchObject({
      host: '10.0.0.2', port: 8102, password: 'backup-secret',
      upstream: { host: '127.0.0.1', port: 7102, password: 'backup-upstream-secret' },
    });
    expect(primary.fallbackUpstream).toBeUndefined();
    expect(backup.fallbackUpstream).toBeUndefined();
    expect(proxies.get('primary')?.upstreamId).toBeUndefined();
    expect(proxies.get('backup')?.upstreamId).toBeUndefined();
  });

  it('代理库中的 Clash 节点禁止绑定上游，订阅节点消失时明确报错', async () => {
    const ordinary = await handlers['proxy:upsert']({
      id: 'ordinary', orgId: 'local', label: 'ordinary', protocol: 'http',
      host: '127.0.0.1', port: 8080, tags: [],
    });
    const selected = await handlers['clashVerge:selectNode']('美国洛杉矶');
    await expect(handlers['proxy:upsert']({ ...selected, upstreamId: ordinary.id }))
      .rejects.toMatchObject({ code: 'E_PROXY_INVALID' });
    await expect(handlers['clashVerge:selectNode']('已删除节点'))
      .rejects.toMatchObject({ code: 'E_PROXY_NOT_FOUND' });
  });

  it('proxy:deleteMany 可批量删除本地 Clash 节点并解除环境引用，单条失败不中断整批', async () => {
    const clashUs = await handlers['clashVerge:selectNode']('美国洛杉矶');
    const clashJp = await handlers['clashVerge:selectNode']('日本 AWS');
    const manual = await handlers['proxy:upsert']({
      id: 'manual-keep', orgId: 'local', label: 'manual-keep', protocol: 'http',
      host: '10.0.0.8', port: 8080, provider: 'manual', tags: [],
    });
    const profile = await handlers['profile:create']({
      name: 'batch-delete-clash-env',
      proxyId: clashUs.id,
      backupProxyId: clashJp.id,
    });

    const results = await handlers['proxy:deleteMany']({
      proxyIds: [clashUs.id, 'missing-proxy-id', clashJp.id],
    });
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ ok: true, value: { proxyId: clashUs.id } });
    expect(results[1]).toMatchObject({ ok: false, error: { code: 'E_PROXY_NOT_FOUND' } });
    expect(results[2]).toEqual({ ok: true, value: { proxyId: clashJp.id } });

    const remaining = await handlers['proxy:list']();
    expect(remaining.map((item) => item.id)).toEqual([manual.id]);
    await expect(handlers['profile:get'](profile.id)).resolves.toMatchObject({
      proxyId: undefined,
      backupProxyId: undefined,
    });
  });
});
