import { request } from 'node:http';
import { isIP } from 'node:net';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel } from '@shadowedge/kernel';
import {
  MihomoRouteManager,
  defaultClashVergeConfigPath,
  defaultMihomoBinaryPath,
} from '@shadowedge/proxy';

const RUN = process.env.SHADOWEDGE_CLASH_SMOKE === '1' && Boolean(process.env.SHADOWEDGE_KERNEL_EXECUTABLE);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function selectedClashGroups(): Promise<Record<string, string>> {
  const body = await new Promise<string>((resolve, reject) => {
    const call = request({ socketPath: '/tmp/verge/verge-mihomo.sock', path: '/proxies' }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { text += chunk; });
      response.on('end', () => resolve(text));
    });
    call.on('error', reject);
    call.end();
  });
  const value: unknown = JSON.parse(body);
  if (!isRecord(value) || !isRecord(value.proxies)) throw new Error('Clash API 未返回节点状态');
  const selected: Record<string, string> = {};
  for (const [name, item] of Object.entries(value.proxies)) {
    if (isRecord(item) && item.type === 'Selector' && typeof item.now === 'string') selected[name] = item.now;
  }
  return selected;
}

function profile(id: string, proxyId: string, root: string): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id, orgId: 'local', name: id, kernel: 'chromium-patched', proxyId,
    fingerprint: generateFingerprint({ seed: `clash-smoke-${id}` }), ownerId: 'local', sharedWith: [],
    storage: { userDataDir: join(root, id), remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: ['about:blank'], status: 'idle', createdAt: now, updatedAt: now,
  };
}

async function exitIp(kernel: BrowserKernel, profileId: string): Promise<string> {
  const page = await kernel.getAutomationContext(profileId).newPage();
  try {
    await page.goto('https://api.ip.sb/ip', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const value = (await page.locator('body').innerText()).trim();
    if (!isIP(value)) throw new Error(`出口检查页未返回 IPv4/IPv6: ${value.slice(0, 120)}`);
    return value;
  } finally {
    await page.close();
  }
}

describe.skipIf(!RUN)('真实 Clash Verge 多 Chromium 独立节点', () => {
  let root = '';
  let manager: MihomoRouteManager | undefined;
  let kernel: BrowserKernel | undefined;

  afterEach(async () => {
    await kernel?.closeAll().catch(() => undefined);
    await manager?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('不同实例出口隔离、同节点复用、关闭回收且不修改 Clash 全局选择', async () => {
    root = await mkdtemp(join(tmpdir(), 'shadowedge-clash-real-'));
    manager = new MihomoRouteManager({
      configPath: process.env.SHADOWEDGE_CLASH_VERGE_CONFIG ?? defaultClashVergeConfigPath(),
      binaryPath: process.env.SHADOWEDGE_MIHOMO_BINARY ?? defaultMihomoBinaryPath(),
      dataDir: join(root, 'runtime'), startupTimeoutMs: 15000,
    });
    const nodes = await manager.listNodes();
    const us = process.env.SHADOWEDGE_CLASH_NODE_US ??
      nodes.find((node) => /美国|洛杉矶|United States|\bUS\b/i.test(node.name))?.name;
    const jp = process.env.SHADOWEDGE_CLASH_NODE_JP ??
      nodes.find((node) => /日本|Japan|\bJP\b/i.test(node.name) && node.name !== us)?.name;
    if (!us || !jp || us === jp) throw new Error('请通过环境变量指定两个不同的 Clash 测试节点');
    const before = await selectedClashGroups();
    const byProxy = new Map([['us-route', us], ['jp-route', jp]]);
    kernel = new BrowserKernel({
      resolveProxy: async (_profileId, proxyId) => {
        const name = byProxy.get(proxyId);
        if (!name || !manager) return undefined;
        const lease = await manager.acquire(name);
        return { ...lease.endpoint, release: lease.release };
      },
    });
    await kernel.launch(profile('chromium-us', 'us-route', root), { profileId: 'chromium-us' });
    await kernel.launch(profile('chromium-jp', 'jp-route', root), { profileId: 'chromium-jp' });
    const [usIp, jpIp] = [await exitIp(kernel, 'chromium-us'), await exitIp(kernel, 'chromium-jp')];
    expect(usIp).not.toBe(jpIp);
    expect(manager.activeRouteCount).toBe(2);

    const shared = await manager.acquire(us);
    const sharedAgain = await manager.acquire(us);
    expect(sharedAgain.endpoint.port).toBe(shared.endpoint.port);
    expect(manager.activeRouteCount).toBe(2);
    await shared.release();
    await sharedAgain.release();
    expect(manager.activeRouteCount).toBe(2);

    await kernel.closeAll();
    await vi.waitFor(() => expect(manager?.activeRouteCount).toBe(0));
    expect(await readdir(join(root, 'runtime', 'mihomo-routes'))).toEqual([]);
    expect(await selectedClashGroups()).toEqual(before);
  }, 180000);
});
