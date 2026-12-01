import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { BrowserStorageState } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { _electron, chromium, type Browser, type ElectronApplication, type Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const KEK = '88'.repeat(32);

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

describe.skipIf(!SMOKE)('Electron 登录态直接关窗与应用重启恢复', () => {
  it('会话 Cookie、LocalStorage 和上次页面在两类重开后均保持登录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-login-restart-'));
    const dbPath = join(dir, 'electron-data', 'shadowedge.db');
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let server: Server | undefined;
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    let connection: Browser | undefined;
    const browserPids: number[] = [];
    const requests: Array<{ url?: string; cookie?: string }> = [];
    const cdpPort = await new Promise<number>((resolve, reject) => {
      const probe = createTcpServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close((error) => error ? reject(error) : resolve(port));
      });
    });
    const kernelWrapper = join(dir, 'chromium-test-wrapper.sh');
    writeFileSync(kernelWrapper, `#!/bin/sh\nexec "${executablePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort} "$@"\n`);
    chmodSync(kernelWrapper, 0o700);

    server = createServer((request, response) => {
      requests.push({ url: request.url, cookie: request.headers.cookie });
      if (request.url?.split('?')[0] === '/login') {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'shop_session=alice; Path=/; HttpOnly; SameSite=Lax',
        });
        response.end(`<script>localStorage.setItem('shop-user','alice');location.replace('/')</script>`);
        return;
      }
      const loggedIn = request.headers.cookie?.includes('shop_session=alice') === true;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(loggedIn
        ? '<!doctype html><title>店铺后台</title><h1>店铺后台</h1><p id="login-user">当前登录：alice</p>'
        : '<!doctype html><title>店铺登录</title><form action="/login"><button type="submit">登录</button></form>');
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const launchApp = async (): Promise<void> => {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: kernelWrapper, SHADOWEDGE_KEK: KEK },
      });
      page = await electronApp.firstWindow();
    };
    const launchProfile = async () => {
      const currentCard = page.locator('article').filter({ hasText: 'login-restart' });
      await currentCard.getByRole('button', { name: '启动', exact: true }).click();
      await currentCard.getByText('● 运行中', { exact: true }).waitFor({ timeout: 30000 });
      const sessionDb = new DatabaseSync(dbPath, { readOnly: true });
      const session = sessionDb.prepare('SELECT pid FROM sessions ORDER BY started_at DESC LIMIT 1').get() as { pid: number };
      sessionDb.close();
      browserPids.push(session.pid);
      connection = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      return connection.contexts()[0]!;
    };
    let restoreCount = 0;
    const expectLoggedIn = async (context: ReturnType<Browser['contexts']>[number]): Promise<void> => {
      const restored = context.pages().find((item) => item.url().startsWith(origin));
      expect(restored, `应恢复 ${origin} 标签页，实际：${context.pages().map((item) => item.url()).join(', ')}`).toBeDefined();
      await restored!.getByRole('heading', { name: '店铺后台', exact: true }).waitFor({ timeout: 15000 });
      expect(await restored!.evaluate(() => localStorage.getItem('shop-user'))).toBe('alice');
      await restored!.getByText('当前登录：alice', { exact: true }).waitFor();
      restoreCount += 1;
      if (artifactDir) await restored!.screenshot({ path: join(artifactDir, `01-login-restored-${restoreCount}.png`), fullPage: true });
    };

    try {
      await launchApp();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('login-restart');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      const card = page.locator('article').filter({ hasText: 'login-restart' });
      await card.waitFor();
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const profile = db.prepare("SELECT id FROM profiles WHERE name = 'login-restart'").get() as { id: string };
      db.close();

      const firstContext = await launchProfile();
      const loginPage = firstContext.pages()[0] ?? await firstContext.newPage();
      await loginPage.goto(origin);
      await loginPage.getByRole('button', { name: '登录', exact: true }).click();
      try {
        await loginPage.getByRole('heading', { name: '店铺后台', exact: true }).waitFor({ timeout: 5000 });
      } catch (error) {
        throw new Error(`登录跳转失败：url=${loginPage.url()} body=${await loginPage.locator('body').innerText()} requests=${JSON.stringify(requests)}`, { cause: error });
      }
      await expect.poll(() => {
        const stateDb = new DatabaseSync(dbPath, { readOnly: true });
        const row = stateDb.prepare('SELECT * FROM profile_storage_states WHERE profile_id = ?').get(profile.id) as {
          state_ciphertext: string; state_wrapped_key: string; state_iv: string;
        };
        stateDb.close();
        const state = JSON.parse(new EnvelopeCrypto(KEK).unseal(
          row.state_ciphertext, row.state_wrapped_key, row.state_iv, 'profile-cookie',
        )) as BrowserStorageState;
        return state.cookies.some((cookie) => cookie.name === 'shop_session' && cookie.value === 'alice');
      }, { timeout: 5000 }).toBe(true);

      const cdp = await connection!.newBrowserCDPSession();
      await cdp.send('Browser.close');
      connection = undefined;
      await card.getByText('● 空闲', { exact: true }).waitFor({ timeout: 15000 });

      const reopenedContext = await launchProfile();
      await expectLoggedIn(reopenedContext);
      await electronApp.close();
      electronApp = undefined;
      connection = undefined;

      await launchApp();
      const restartedCard = page.locator('article').filter({ hasText: 'login-restart' });
      await restartedCard.getByText('● 空闲', { exact: true }).waitFor();
      await page.getByText('登录态自动保护', { exact: true }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-before-login-restore.png'), fullPage: true });
      const restartedContext = await launchProfile();
      await expectLoggedIn(restartedContext);
      await restartedCard.getByRole('button', { name: '停止', exact: true }).click();
      await page.getByText('环境已停止，登录态已加密保存', { exact: true }).waitFor();
      await restartedCard.getByText('● 空闲', { exact: true }).waitFor();
    } finally {
      await electronApp?.close().catch(() => undefined);
      await connection?.close().catch(() => undefined);
      for (const pid of browserPids) if (isRunning(pid)) process.kill(pid, 'SIGKILL');
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
