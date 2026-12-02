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
import { startPasskeyTestServer, type PasskeyTestServer } from './passkey-test-server.js';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

describe.skipIf(!SMOKE)('Passkey 单环境产品链路', () => {
  it('账号创建、网站签名、环境重开恢复和当前会话删除均通过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-passkey-product-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let handle: ShadowEdgeDb | undefined;
    let kernel: BrowserKernel | undefined;
    let handlers: Handlers | undefined;
    let testServer: PasskeyTestServer | undefined;
    let profileId = '';
    try {
      testServer = await startPasskeyTestServer();
      handle = openDatabase(join(dir, 'shadowedge.db'));
      const crypto = new EnvelopeCrypto('73'.repeat(32));
      const accountRepo = new AccountRepository(handle, crypto);
      kernel = new BrowserKernel({
        drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      });
      handlers = createHandlers({
        ipCheckUrl: 'about:blank',
        logger: createConsoleLogger({ test: 'passkey-product' }),
        emit: () => undefined,
        profileRepo: new ProfileRepository(handle),
        groupRepo: new GroupRepository(handle),
        proxyRepo: new ProxyRepository(handle, crypto),
        accountRepo,
        rpaRepo: new RpaRepository(handle),
        storageStateRepo: new StorageStateRepository(handle, crypto),
        audit: new AuditLog(handle),
        sessions: new SessionRepository(handle),
        kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
        kernel,
        profilesDir: join(dir, 'profiles'),
        rpaArtifactsDir: join(dir, 'rpa'),
      });
      const profile = await handlers['profile:create']({
        name: 'passkey-product',
        platform: 'host',
        fingerprintSeed: 'passkey-product',
        startupUrls: [testServer.origin],
      });
      profileId = profile.id;
      const account = await handlers['account:upsert']({
        profileId,
        label: '本地 Passkey 商店',
        origin: testServer.origin,
        username: 'alice@example.com',
        usernameSelector: '#unused-email',
        passwordSelector: '#unused-password',
        password: 'local-only-placeholder',
      });
      await handlers['profile:launch']({ profileId });
      let context = kernel.getAutomationContext(profileId);
      let page = context.pages().find((item) => item.url().startsWith(testServer!.origin));
      expect(page).toBeDefined();
      await page!.getByRole('heading', { name: 'Passkey 真实 WebAuthn 验证' }).waitFor();

      const secondPage = await context.newPage();
      await secondPage.goto(testServer.origin);
      await secondPage.getByRole('heading', { name: 'Passkey 真实 WebAuthn 验证' }).waitFor();
      const registration = handlers['passkey:register']({ accountId: account.id });
      await page!.bringToFront();
      await page!.getByRole('button', { name: '创建 Passkey', exact: true }).click();
      const created = await registration;
      expect(created).toMatchObject({ accountId: account.id, profileId, rpId: 'localhost' });
      expect(JSON.stringify(created)).not.toContain('privateKey');
      expect(JSON.stringify(created)).not.toContain('credentialId');
      await page!.locator('body[data-registration="success"]').waitFor();
      if (artifactDir) await page!.screenshot({ path: join(artifactDir, '00-product-passkey-created.png'), fullPage: true });
      await page!.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await page!.locator('body[data-login="success"]').waitFor({ timeout: 30000 });
      await expect.poll(() => accountRepo.passkeys.list(account.id)[0]?.signCount).toBeGreaterThan(created.signCount);
      const firstAssertionCount = accountRepo.passkeys.list(account.id)[0]!.signCount;
      await secondPage.bringToFront();
      await secondPage.getByRole('button', { name: '免用户名发现式登录', exact: true }).click();
      await secondPage.locator('body[data-login="discoverable-success"]').waitFor({ timeout: 30000 });
      await expect.poll(() => accountRepo.passkeys.list(account.id)[0]?.signCount).toBeGreaterThan(firstAssertionCount);
      if (artifactDir) await secondPage.screenshot({ path: join(artifactDir, '01-product-passkey-cross-tab-discoverable.png'), fullPage: true });
      const privateKey = accountRepo.passkeys.reveal(created.id).privateKey;
      const raw = handle.db.prepare('SELECT * FROM passkey_credentials WHERE id = ?').get(created.id);
      expect(JSON.stringify(raw)).not.toContain(privateKey);
      expect(testServer.requestBodies.join('\n')).not.toContain(privateKey);

      await handlers['profile:close'](profileId);
      await handlers['profile:launch']({ profileId });
      context = kernel.getAutomationContext(profileId);
      page = context.pages().find((item) => item.url().startsWith(testServer!.origin));
      expect(page).toBeDefined();
      await page!.getByRole('heading', { name: 'Passkey 真实 WebAuthn 验证' }).waitFor();
      const previousCount = accountRepo.passkeys.list(account.id)[0]!.signCount;
      await page!.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await page!.locator('body[data-login="success"]').waitFor({ timeout: 30000 });
      await expect.poll(() => accountRepo.passkeys.list(account.id)[0]?.signCount).toBeGreaterThan(previousCount);
      expect(accountRepo.passkeys.reveal(created.id).privateKey).toBe(privateKey);
      if (artifactDir) await page!.screenshot({ path: join(artifactDir, '02-product-passkey-restored-login.png'), fullPage: true });

      await handlers['passkey:delete']({ id: created.id });
      expect(await handlers['passkey:list'](account.id)).toEqual([]);
      await page!.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await expect.poll(() => page!.locator('#status').innerText()).toContain('登录失败');
    } finally {
      if (handlers && profileId) await handlers['profile:close'](profileId).catch(() => undefined);
      await kernel?.closeAll().catch(() => undefined);
      handle?.close();
      if (testServer) await new Promise<void>((resolve) => testServer.server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
