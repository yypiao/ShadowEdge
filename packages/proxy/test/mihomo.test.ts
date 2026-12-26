import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MihomoRouteManager, clashVergeCredential, listClashVergeNodes } from '../src/mihomo.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-mihomo.mjs', import.meta.url));
const nodes = [
  { name: '美国测试节点', type: 'vless', server: 'us.example.com', uuid: 'secret-us' },
  { name: '日本测试节点', type: 'ss', server: 'jp.example.com', password: 'secret-jp' },
];

describe('Clash Verge 节点与独立 Mihomo 路由', () => {
  let root: string;
  let configPath: string;
  let manager: MihomoRouteManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'shadowedge-mihomo-test-'));
    configPath = join(root, 'clash-verge.yaml');
    await writeFile(configPath, dump({ proxies: nodes }), { mode: 0o600 });
    manager = new MihomoRouteManager({
      configPath,
      binaryPath: process.execPath,
      dataDir: join(root, 'runtime'),
      startupTimeoutMs: 3000,
      argumentsFor: () => [fixture],
    });
  });

  afterEach(async () => {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  });

  it('只披露节点名称和类型，凭据不进入领域对象', async () => {
    const listed = await listClashVergeNodes(configPath);
    expect(listed).toEqual(nodes.map(({ name, type }) => ({ name, type })));
    const credential = clashVergeCredential(listed[0]!);
    expect(credential).toMatchObject({ provider: 'clash-verge', externalRef: '美国测试节点', port: 0 });
    expect(JSON.stringify(credential)).not.toContain('secret-us');
    expect(credential.id).toBe(clashVergeCredential(listed[0]!).id);
  });

  it('不同节点端口隔离，同节点引用计数复用且释放幂等', async () => {
    const us = await manager.acquire('美国测试节点');
    const usAgain = await manager.acquire('美国测试节点');
    const jp = await manager.acquire('日本测试节点');
    expect(us.endpoint.port).toBe(usAgain.endpoint.port);
    expect(us.endpoint.port).not.toBe(jp.endpoint.port);
    expect(manager.activeRouteCount).toBe(2);
    await us.release();
    await us.release();
    expect(manager.activeRouteCount).toBe(2);
    await usAgain.release();
    expect(manager.activeRouteCount).toBe(1);
    await jp.release();
    expect(manager.activeRouteCount).toBe(0);
    const runtimeFiles = await readdir(join(root, 'runtime', 'mihomo-routes'));
    expect(runtimeFiles).toEqual([]);
    expect(await readFile(configPath, 'utf8')).toContain('secret-us');
  });

  it('并发选择同一节点只启动一个进程', async () => {
    const leases = await Promise.all(Array.from({ length: 6 }, () => manager.acquire('美国测试节点')));
    expect(new Set(leases.map((lease) => lease.endpoint.port)).size).toBe(1);
    expect(manager.activeRouteCount).toBe(1);
    await Promise.all(leases.map((lease) => lease.release()));
    expect(manager.activeRouteCount).toBe(0);
  });

  it('节点名包含规则特殊字符时仍使用固定内部策略', async () => {
    await writeFile(configPath, dump({ proxies: [
      { name: '美国, MATCH,直连', type: 'ss', server: 'jp.example.com', password: 'secret-jp' },
    ] }));
    const lease = await manager.acquire('美国, MATCH,直连');
    expect(lease.endpoint.host).toBe('127.0.0.1');
    await lease.release();
    expect(manager.activeRouteCount).toBe(0);
  });

  it('子进程无法执行时启动失败且可回收运行目录', async () => {
    const invalid = new MihomoRouteManager({
      configPath, binaryPath: configPath, dataDir: join(root, 'invalid-runtime'), startupTimeoutMs: 500,
    });
    await expect(invalid.acquire('美国测试节点')).rejects.toMatchObject({
      code: 'E_PROXY_PROVIDER_UNAVAILABLE',
    });
    expect(invalid.activeRouteCount).toBe(0);
    await invalid.close();
  });

  it('节点被订阅删除后明确报错，不直连降级', async () => {
    await expect(manager.acquire('不存在节点')).rejects.toMatchObject({ code: 'E_PROXY_NOT_FOUND' });
    expect(manager.activeRouteCount).toBe(0);
  });

  it('exportNodeConfig 导出单节点 JSON 后，即使本机无订阅文件也能通过 acquireNodeConfig 跨机启动', async () => {
    const exported = await manager.exportNodeConfig('美国测试节点');
    const parsed = JSON.parse(exported) as { name: string; type: string; server: string };
    expect(parsed.name).toBe('美国测试节点');
    expect(parsed.server).toBe('us.example.com');

    // 模拟另一台电脑：configPath 指向不存在的文件，但使用云端同步下来的节点配置仍能正常启动与释放
    const remoteManager = new MihomoRouteManager({
      configPath: join(root, 'missing-clash-verge.yaml'),
      binaryPath: process.execPath,
      dataDir: join(root, 'remote-runtime'),
      startupTimeoutMs: 3000,
      argumentsFor: () => [fixture],
    });
    const lease = await remoteManager.acquireNodeConfig('cloud-proxy-1', exported);
    expect(lease.endpoint.host).toBe('127.0.0.1');
    expect(lease.endpoint.port).toBeGreaterThan(0);
    expect(remoteManager.activeRouteCount).toBe(1);
    await lease.release();
    expect(remoteManager.activeRouteCount).toBe(0);
    await remoteManager.close();
  });
});
