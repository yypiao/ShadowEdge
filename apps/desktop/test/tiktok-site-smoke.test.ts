import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';

interface ProxySecret {
  id: string;
  protocol?: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const primaryProxyId = process.env.SHADOWEDGE_PROXY_ID;
const backupProxyId = process.env.SHADOWEDGE_BACKUP_PROXY_ID;
const SMOKE =
  process.env.SHADOWEDGE_SITE_SMOKE === '1' &&
  executablePath !== undefined &&
  primaryProxyId !== undefined &&
  backupProxyId !== undefined;
const SELLER_URL = 'https://seller.tiktokshopglobalselling.com/';

// 仅访问公开页面并验证本地存储；不填写账号、不处理验证码、不执行发布。
describe.skipIf(!SMOKE)('T71 TikTok 真实站点与出口验收', () => {
  let dir: string;
  let kernel: BrowserKernel;
  let profile: BrowserProfile;
  const evidence: Record<string, unknown> = {
    primaryProxyId,
    backupProxyId,
    accountCredentialsIncluded: false,
    publishAttempted: false,
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-t71-tiktok-'));
    const secrets = JSON.parse(
      readFileSync(
        process.env.SHADOWEDGE_PROXY_FILE ??
          join(process.cwd(), 'experiments/.secrets/test-proxies.json'),
        'utf8',
      ),
    ) as ProxySecret[];
    const selected = new Map(secrets.map((secret) => [secret.id, secret]));
    for (const id of [primaryProxyId, backupProxyId]) {
      if (!selected.has(id!)) throw new Error(`真实站点代理 ${id} 不存在`);
    }
    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (_profileId, proxyId) => selected.get(proxyId),
    });
    const now = new Date().toISOString();
    profile = {
      id: 't71-tiktok-public',
      orgId: 'local',
      name: 't71-tiktok-public',
      kernel: 'chromium-patched',
      fingerprint: generateFingerprint({
        seed: 't71-tiktok-public',
        platform: 'host',
        catalogVersion: CURRENT_CATALOG_VERSION,
      }),
      proxyId: primaryProxyId!,
      backupProxyId: backupProxyId!,
      proxyFailover: { enabled: true },
      ownerId: 'local-user',
      sharedWith: [],
      storage: { userDataDir: join(dir, 'profile'), remoteRevision: 0, syncMode: 'local-only' },
      startupUrls: [],
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    };
  });

  afterAll(async () => {
    await kernel?.closeAll().catch(() => undefined);
    if (process.env.SHADOWEDGE_SITE_REPORT) {
      writeFileSync(process.env.SHADOWEDGE_SITE_REPORT, `${JSON.stringify(evidence, null, 2)}\n`, {
        mode: 0o600,
      });
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 30000);

  it('卖家公开页、普通站直连、强制代理出口与重启存储连续', async () => {
    await kernel.launch(profile, { profileId: profile.id });
    const context = kernel.getAutomationContext(profile.id);
    const seller = context.pages()[0] ?? (await context.newPage());
    const response = await seller.goto(SELLER_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    expect(response?.status()).toBeLessThan(400);
    await seller.waitForTimeout(2500);
    const sellerState = await seller.evaluate(() => ({
      host: location.hostname,
      title: document.title,
      text: document.body?.innerText.slice(0, 5000) ?? '',
      mp4: document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"'),
    }));
    expect(sellerState.text.length).toBeGreaterThan(20);
    expect(sellerState.text).toMatch(/登录|log in|sign in/i);
    expect(sellerState.text).not.toMatch(/captcha|verify you are human|安全验证|滑块验证/i);
    expect(sellerState.mp4).not.toBe('');
    expect((await kernel.inspectTabNetworkRouting(profile.id, seller)).route).toBe('proxy');
    evidence.seller = {
      host: sellerState.host,
      title: sellerState.title,
      mp4: sellerState.mp4,
      route: 'proxy',
      proxyActive: kernel.getProxyStatus(profile.id)?.active,
    };
    await seller.evaluate(() => localStorage.setItem('t71-restart-marker', 'persistent-value'));

    const ordinary = await context.newPage();
    const ordinaryResponse = await ordinary.goto('https://example.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    expect(ordinaryResponse?.status()).toBeLessThan(400);
    expect((await kernel.inspectTabNetworkRouting(profile.id, ordinary)).route).toBe('direct');
    await ordinary.goto('https://api.ip.sb/ip', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const directExit = (await ordinary.locator('body').innerText()).trim();
    expect(directExit).not.toBe('');

    const proxied = await context.newPage();
    await kernel.setTabProxyMode(profile.id, proxied, 'proxy');
    await proxied.goto('https://api.ip.sb/ip', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const proxyExit = (await proxied.locator('body').innerText()).trim();
    expect(proxyExit).not.toBe('');
    expect(proxyExit).not.toBe(directExit);
    expect((await kernel.inspectTabNetworkRouting(profile.id, proxied)).route).toBe('proxy');
    evidence.exits = { distinct: true, ordinaryRoute: 'direct', forcedRoute: 'proxy' };
    await kernel.setTabProxyMode(profile.id, proxied, 'auto');

    await kernel.close(profile.id);
    await kernel.launch(profile, { profileId: profile.id });
    const restarted =
      kernel.getAutomationContext(profile.id).pages()[0] ??
      (await kernel.getAutomationContext(profile.id).newPage());
    await restarted.goto(SELLER_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    expect(await restarted.evaluate(() => localStorage.getItem('t71-restart-marker'))).toBe(
      'persistent-value',
    );
    evidence.restartStorage = 'persistent';
  }, 240000);
});
