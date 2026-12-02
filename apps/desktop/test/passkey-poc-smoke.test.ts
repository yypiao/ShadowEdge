import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';
import type { BrowserProfile } from '@shadowedge/core';
import type { BrowserContext, CDPSession, Page } from 'patchright';
import { startPasskeyTestServer, type PasskeyTestServer } from './passkey-test-server.js';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

interface VirtualCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
  largeBlob?: string;
  backupEligibility?: boolean;
  backupState?: boolean;
  userName?: string;
  userDisplayName?: string;
}

interface AuthenticatorHarness {
  session: CDPSession;
  authenticatorId: string;
  created: () => VirtualCredential | undefined;
  asserted: () => VirtualCredential | undefined;
}

describe.skipIf(!SMOKE)('Passkey CTAP2 独立技术预研', () => {
  it('真实创建、签名登录、私钥加密和新浏览器目录恢复均通过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-passkey-poc-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let testServer: PasskeyTestServer | undefined;
    let kernel: BrowserKernel | undefined;
    let restoredKernel: BrowserKernel | undefined;
    try {
      testServer = await startPasskeyTestServer();
      kernel = createKernel();
      const profile = makeProfile('passkey-poc-original', join(dir, 'original-profile'));
      await kernel.launch(profile, {});
      const context = kernel.getAutomationContext(profile.id);
      const page = await openTestPage(context, testServer.origin);
      const authenticator = await createAuthenticator(context, page);
      await page.getByRole('button', { name: '创建 Passkey', exact: true }).click();
      try {
        await page.locator('body[data-registration="success"]').waitFor({ timeout: 30000 });
      } catch (error) {
        if (artifactDir) await page.screenshot({ path: join(artifactDir, 'debug-passkey-register.png'), fullPage: true });
        throw new Error(`注册未完成：${await page.locator('#status').innerText()}；请求=${testServer.requestBodies.join(' | ')}`, { cause: error });
      }
      await expect.poll(() => authenticator.created()).toBeDefined();
      const created = authenticator.created()!;
      expect(created).toMatchObject({ isResidentCredential: true, rpId: 'localhost', signCount: expect.any(Number) });
      expect(created.signCount).toBeGreaterThanOrEqual(0);
      expect(created.privateKey.length).toBeGreaterThan(40);
      expect(created.userHandle).toBeDefined();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-passkey-created.png'), fullPage: true });

      await page.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await page.locator('body[data-login="success"]').waitFor({ timeout: 30000 });
      await expect.poll(() => authenticator.asserted()).toBeDefined();
      const asserted = authenticator.asserted()!;
      expect(asserted.credentialId).toBe(created.credentialId);
      expect(asserted.signCount).toBeGreaterThan(created.signCount);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-passkey-login-verified.png'), fullPage: true });

      const crypto = new EnvelopeCrypto('aa'.repeat(32));
      const contextId = 'passkey-poc-original-profile';
      const sealed = crypto.sealContext(JSON.stringify(asserted), 'passkey-credential', contextId);
      expect(JSON.stringify(sealed)).not.toContain(asserted.privateKey);
      expect(JSON.stringify(sealed)).not.toContain(asserted.credentialId);
      const restored = JSON.parse(crypto.unsealContext(
        sealed.ciphertext, sealed.wrappedKey, sealed.iv, 'passkey-credential', contextId,
      )) as VirtualCredential;
      expect(restored).toEqual(asserted);
      await authenticator.session.detach();
      await kernel.closeAll();
      kernel = undefined;

      restoredKernel = createKernel();
      const restoredProfile = makeProfile('passkey-poc-restored', join(dir, 'restored-profile'));
      await restoredKernel.launch(restoredProfile, {});
      const restoredContext = restoredKernel.getAutomationContext(restoredProfile.id);
      const restoredPage = await openTestPage(restoredContext, testServer.origin);
      const restoredAuthenticator = await createAuthenticator(restoredContext, restoredPage);
      await restoredAuthenticator.session.send('WebAuthn.addCredential', {
        authenticatorId: restoredAuthenticator.authenticatorId,
        credential: restored,
      });
      const credentials = await restoredAuthenticator.session.send('WebAuthn.getCredentials', {
        authenticatorId: restoredAuthenticator.authenticatorId,
      });
      expect(credentials.credentials).toHaveLength(1);
      expect(credentials.credentials[0]).toMatchObject({
        credentialId: asserted.credentialId,
        privateKey: asserted.privateKey,
        signCount: asserted.signCount,
      });

      await restoredPage.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await restoredPage.locator('body[data-login="success"]').waitFor({ timeout: 30000 });
      await expect.poll(() => restoredAuthenticator.asserted()).toBeDefined();
      const restoredAssertion = restoredAuthenticator.asserted()!;
      expect(restoredAssertion.signCount).toBeGreaterThan(asserted.signCount);
      expect(testServer.requestBodies.join('\n')).not.toContain(asserted.privateKey);
      if (artifactDir) await restoredPage.screenshot({ path: join(artifactDir, '02-passkey-restored-login.png'), fullPage: true });
    } finally {
      await restoredKernel?.closeAll().catch(() => undefined);
      await kernel?.closeAll().catch(() => undefined);
      if (testServer) await new Promise<void>((resolve) => testServer.server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

function createKernel(): BrowserKernel {
  return new BrowserKernel({
    drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
  });
}

function makeProfile(id: string, userDataDir: string): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id,
    orgId: 'local',
    name: id,
    tags: [],
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: id }),
    ownerId: 'local',
    sharedWith: [],
    storage: { userDataDir, remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

async function openTestPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Passkey 真实 WebAuthn 验证', exact: true }).waitFor();
  return page;
}

async function createAuthenticator(context: BrowserContext, page: Page): Promise<AuthenticatorHarness> {
  const session = await context.newCDPSession(page);
  await session.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      automaticPresenceSimulation: true,
      isUserVerified: true,
      defaultBackupEligibility: false,
      defaultBackupState: false,
    },
  });
  let created: VirtualCredential | undefined;
  let asserted: VirtualCredential | undefined;
  session.on('WebAuthn.credentialAdded', (event) => { created = event.credential; });
  session.on('WebAuthn.credentialAsserted', (event) => { asserted = event.credential; });
  return { session, authenticatorId, created: () => created, asserted: () => asserted };
}
