import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { _electron, chromium, type Browser, type BrowserContext, type ElectronApplication, type Page } from 'patchright';
import { parsePasskeyMaterial } from '../src/main/services/passkey-repository.js';
import { startPasskeyTestServer, type PasskeyTestServer } from './passkey-test-server.js';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const KEK = '74'.repeat(32);

describe.skipIf(!SMOKE)('Electron Passkey 单环境管理 UI', () => {
  it('创建引导、真实网站注册、应用重开恢复和删除都有清晰反馈', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-passkey-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    const dbPath = join(dir, 'electron-data', 'shadowedge.db');
    let testServer: PasskeyTestServer | undefined;
    let electronApp: ElectronApplication | undefined;
    let connection: Browser | undefined;
    let appPage: Page;
    try {
      testServer = await startPasskeyTestServer();
      const cdpPort = await availablePort();
      const kernelWrapper = join(dir, 'chromium-test-wrapper.sh');
      writeFileSync(kernelWrapper, `#!/bin/sh\nexec "${executablePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort} "$@"\n`);
      chmodSync(kernelWrapper, 0o700);
      const launchApp = async () => {
        electronApp = await _electron.launch({
          executablePath: electronBinary,
          args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
          cwd: dir,
          env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: kernelWrapper, SHADOWEDGE_KEK: KEK },
        });
        appPage = await electronApp.firstWindow();
      };
      const launchProfile = async (): Promise<BrowserContext> => {
        await appPage.getByRole('button', { name: '环境管理', exact: true }).click();
        const card = appPage.locator('article').filter({ hasText: 'passkey-ui' });
        await card.getByRole('button', { name: '启动', exact: true }).click();
        await card.getByText('● 运行中', { exact: true }).waitFor({ timeout: 30000 });
        connection = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
        const context = connection.contexts()[0]!;
        const browserPage = context.pages().find((item) => item.url().startsWith(testServer!.origin));
        expect(browserPage).toBeDefined();
        await browserPage!.getByRole('heading', { name: 'Passkey 真实 WebAuthn 验证' }).waitFor();
        return context;
      };
      const stopProfile = async () => {
        await connection?.close().catch(() => undefined);
        connection = undefined;
        await appPage.getByRole('button', { name: '环境管理', exact: true }).click();
        const card = appPage.locator('article').filter({ hasText: 'passkey-ui' });
        await card.getByRole('button', { name: '停止', exact: true }).click();
        await card.getByText('● 空闲', { exact: true }).waitFor({ timeout: 30000 });
      };
      const openPasskeyDialog = async () => {
        await appPage.getByRole('button', { name: '账号凭据', exact: true }).click();
        await appPage.getByRole('button', { name: 'Passkey', exact: true }).click();
        await appPage.getByRole('dialog', { name: 'Passkey 管理 UI Passkey 账号', exact: true }).waitFor();
      };

      await launchApp();
      await appPage.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await appPage.getByPlaceholder('例如：美区亚马逊-01').fill('passkey-ui');
      await appPage.getByLabel('启动页面', { exact: true }).fill(testServer.origin);
      await appPage.getByRole('button', { name: '创建环境', exact: true }).click();
      await appPage.locator('article').filter({ hasText: 'passkey-ui' }).waitFor();
      await appPage.getByRole('button', { name: '账号凭据', exact: true }).click();
      await appPage.getByRole('button', { name: '新增账号', exact: true }).first().click();
      await appPage.getByLabel('凭据名称', { exact: true }).fill('UI Passkey 账号');
      await appPage.getByLabel('网站 Origin', { exact: true }).fill(testServer.origin);
      await appPage.getByLabel('用户名', { exact: true }).fill('alice@example.com');
      await appPage.getByLabel('密码', { exact: true }).fill('local-ui-password');
      await appPage.getByRole('button', { name: '加密保存', exact: true }).click();
      await appPage.getByText('UI Passkey 账号', { exact: true }).waitFor();

      await openPasskeyDialog();
      await appPage.getByText('还没有 Passkey', { exact: true }).waitFor();
      await appPage.getByRole('button', { name: '开始创建 Passkey', exact: true }).waitFor();
      expect(await appPage.getByRole('button', { name: '开始创建 Passkey', exact: true }).isDisabled()).toBe(true);
      await appPage.getByText('请先启动「passkey-ui」', { exact: false }).waitFor();
      if (artifactDir) await appPage.screenshot({ path: join(artifactDir, '00-passkey-ui-empty.png'), fullPage: true });
      await appPage.getByRole('button', { name: '关闭 Passkey 管理', exact: true }).click();

      let context = await launchProfile();
      let browserPage = context.pages().find((item) => item.url().startsWith(testServer!.origin))!;
      await openPasskeyDialog();
      expect(await appPage.getByRole('button', { name: '开始创建 Passkey', exact: true }).isDisabled()).toBe(false);
      await appPage.getByRole('button', { name: '开始创建 Passkey', exact: true }).click();
      await appPage.getByText('验证器已就绪，等待网站创建', { exact: true }).waitFor();
      if (artifactDir) await appPage.screenshot({ path: join(artifactDir, '01-passkey-ui-waiting.png'), fullPage: true });
      await browserPage.getByRole('button', { name: '创建 Passkey', exact: true }).click();
      await appPage.locator('.passkey-item').waitFor({ timeout: 30000 });
      expect(await appPage.locator('.passkey-item').innerText()).toContain('localhost');
      if (artifactDir) await appPage.screenshot({ path: join(artifactDir, '02-passkey-ui-created.png'), fullPage: true });
      await browserPage.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await browserPage.locator('body[data-login="success"]').waitFor({ timeout: 30000 });

      const db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare('SELECT * FROM passkey_credentials').get() as {
        id: string; secret_ciphertext: string; secret_wrapped_key: string; secret_iv: string;
      };
      db.close();
      const secretValue: unknown = JSON.parse(new EnvelopeCrypto(KEK).unsealContext(
        row.secret_ciphertext, row.secret_wrapped_key, row.secret_iv, 'passkey-credential', row.id,
      ));
      const privateKey = parsePasskeyMaterial(secretValue).privateKey;
      expect(JSON.stringify(row)).not.toContain(privateKey);
      expect(testServer.requestBodies.join('\n')).not.toContain(privateKey);
      expect(await appPage.getByRole('dialog').innerText()).not.toContain(privateKey);

      await appPage.getByRole('button', { name: '关闭 Passkey 管理', exact: true }).click();
      await stopProfile();
      await electronApp.close();
      electronApp = undefined;

      await launchApp();
      context = await launchProfile();
      browserPage = context.pages().find((item) => item.url().startsWith(testServer!.origin))!;
      await openPasskeyDialog();
      expect(await appPage.locator('.passkey-item').innerText()).toContain('签名 2 次');
      expect(await appPage.locator('.passkey-item').innerText()).toContain('最近使用');
      if (artifactDir) await appPage.screenshot({ path: join(artifactDir, '03-passkey-ui-restored.png'), fullPage: true });
      await browserPage.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await browserPage.locator('body[data-login="success"]').waitFor({ timeout: 30000 });

      appPage.once('dialog', (dialog) => { void dialog.accept(); });
      await appPage.getByRole('button', { name: '删除 Passkey localhost', exact: true }).click();
      await appPage.getByText('还没有 Passkey', { exact: true }).waitFor();
      if (artifactDir) await appPage.screenshot({ path: join(artifactDir, '04-passkey-ui-deleted.png'), fullPage: true });
      await browserPage.getByRole('button', { name: '使用 Passkey 登录', exact: true }).click();
      await expect.poll(() => browserPage.locator('#status').innerText()).toContain('登录失败');
      await appPage.getByRole('button', { name: '关闭 Passkey 管理', exact: true }).click();
      await stopProfile();
    } catch (error) {
      if (artifactDir && appPage!) await appPage.screenshot({ path: join(artifactDir, 'debug-passkey-ui.png'), fullPage: true }).catch(() => undefined);
      throw error;
    } finally {
      await electronApp?.close().catch(() => undefined);
      await connection?.close().catch(() => undefined);
      if (testServer) await new Promise<void>((resolve) => testServer.server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

async function availablePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createTcpServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}
