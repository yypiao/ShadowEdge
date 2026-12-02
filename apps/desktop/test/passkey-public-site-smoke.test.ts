import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createConsoleLogger } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';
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

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const PUBLIC_SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && process.env.SHADOWEDGE_PUBLIC_SMOKE === '1' && executablePath !== undefined;
const ORIGIN = 'https://webauthn.io';

describe.skipIf(!PUBLIC_SMOKE)('公开 WebAuthn.io 站点兼容', () => {
  it('正式环境完成一次性账号注册、站点验证、重开恢复和签名认证', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-passkey-public-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let handle: ShadowEdgeDb | undefined;
    let kernel: BrowserKernel | undefined;
    let handlers: Handlers | undefined;
    let profileId = '';
    try {
      handle = openDatabase(join(dir, 'shadowedge.db'));
      const crypto = new EnvelopeCrypto('75'.repeat(32));
      const accountRepo = new AccountRepository(handle, crypto);
      kernel = new BrowserKernel({ drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })] });
      handlers = createHandlers({
        ipCheckUrl: 'about:blank', logger: createConsoleLogger({ test: 'passkey-public' }), emit: () => undefined,
        profileRepo: new ProfileRepository(handle), groupRepo: new GroupRepository(handle),
        proxyRepo: new ProxyRepository(handle, crypto), accountRepo, rpaRepo: new RpaRepository(handle),
        storageStateRepo: new StorageStateRepository(handle, crypto), audit: new AuditLog(handle),
        sessions: new SessionRepository(handle), kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
        kernel, profilesDir: join(dir, 'profiles'), rpaArtifactsDir: join(dir, 'rpa'),
      });
      const profile = await handlers['profile:create']({
        name: 'passkey-public-webauthn-io', platform: 'host', fingerprintSeed: 'passkey-public-webauthn-io', startupUrls: [ORIGIN],
      });
      profileId = profile.id;
      const account = await handlers['account:upsert']({
        profileId, label: 'WebAuthn.io 一次性演示账号', origin: ORIGIN, username: 'demo@example.com',
        usernameSelector: '#input-email', passwordSelector: '#unused-password', password: 'unused-public-demo-only',
      });
      await handlers['profile:launch']({ profileId });
      let context = kernel.getAutomationContext(profileId);
      let page = context.pages().find((item) => item.url().startsWith(ORIGIN));
      expect(page).toBeDefined();
      await page!.locator('#input-email').waitFor({ timeout: 45000 });
      const username = `shadowedge-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const registration = handlers['passkey:register']({ accountId: account.id });
      await page!.bringToFront();
      await page!.locator('#input-email').fill(username);
      await page!.getByRole('button', { name: 'Register', exact: true }).click();
      const created = await registration;
      expect(created).toMatchObject({ accountId: account.id, profileId, rpId: 'webauthn.io' });
      await expect.poll(() => page!.locator('body').innerText(), { timeout: 30000 })
        .toMatch(/registration successful|registered successfully|success!/i);
      if (artifactDir) await page!.screenshot({ path: join(artifactDir, '01-webauthn-io-registered.png'), fullPage: true });

      await page!.bringToFront();
      await page!.getByRole('button', { name: 'Authenticate', exact: true }).click();
      await expect.poll(() => page!.locator('body').innerText(), { timeout: 30000 })
        .toMatch(/you're logged in!/i);
      await expect.poll(() => accountRepo.passkeys.list(account.id)[0]?.signCount).toBeGreaterThan(created.signCount);
      if (artifactDir) await page!.screenshot({ path: join(artifactDir, '02-webauthn-io-authenticated.png'), fullPage: true });
      const countBeforeRestart = accountRepo.passkeys.list(account.id)[0]!.signCount;

      await handlers['profile:close'](profileId);
      await handlers['profile:launch']({ profileId });
      context = kernel.getAutomationContext(profileId);
      page = context.pages().find((item) => item.url().startsWith(ORIGIN));
      expect(page).toBeDefined();
      // 登录成功页会随标签页恢复；回到首页才能再次执行认证。
      await page!.goto(ORIGIN);
      await page!.locator('#input-email').waitFor({ timeout: 45000 });
      await page!.bringToFront();
      await page!.locator('#input-email').fill(username);
      await page!.getByRole('button', { name: 'Authenticate', exact: true }).click();
      await expect.poll(() => page!.locator('body').innerText(), { timeout: 30000 })
        .toMatch(/you're logged in!/i);
      await expect.poll(() => accountRepo.passkeys.list(account.id)[0]?.signCount).toBeGreaterThan(countBeforeRestart);
      if (artifactDir) await page!.screenshot({ path: join(artifactDir, '03-webauthn-io-restored-authenticated.png'), fullPage: true });
    } finally {
      if (handlers && profileId) await handlers['profile:close'](profileId).catch(() => undefined);
      await kernel?.closeAll().catch(() => undefined);
      handle?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);
});
