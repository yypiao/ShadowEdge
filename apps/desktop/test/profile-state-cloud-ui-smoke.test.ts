import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { _electron, chromium, type Browser, type ElectronApplication, type Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const databaseUrl = process.env.SHADOWEDGE_SYNC_DATABASE_URL;
const SMOKE =
  process.env.SHADOWEDGE_SMOKE === '1' &&
  process.env.SHADOWEDGE_SYNC_SMOKE === '1' &&
  executablePath !== undefined &&
  databaseUrl !== undefined &&
  new URL(databaseUrl).pathname.includes('test');
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const serverBinary = fileURLToPath(new URL('../../server/dist/shadowedge-server', import.meta.url));
const KEK = '33'.repeat(32);
const PROFILE_NAME = 'cloud-state-ui';
const EMAIL = `cloud-${Date.now()}@example.com`;
const PASSWORD = 'cloud-test-password';

interface Device {
  name: string;
  dir: string;
  cdpPort: number;
  app?: ElectronApplication;
  page?: Page;
  connection?: Browser;
}

describe.skipIf(!SMOKE)('真实双设备登录态云同步 UI', () => {
  it('上传、离线重试、第二设备恢复并在真实 Chromium 保持登录', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shadowedge-state-cloud-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    const devices: Device[] = [
      { name: 'one', dir: join(root, 'device-one'), cdpPort: await freePort() },
      { name: 'two', dir: join(root, 'device-two'), cdpPort: await freePort() },
    ];
    let site: Server | undefined;
    let syncServer: ChildProcess | undefined;
    const syncPort = await freePort();
    const syncOrigin = `http://127.0.0.1:${syncPort}`;
    try {
      site = await startLoginSite();
      const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      syncServer = await startSyncServer(syncPort, databaseUrl!);
      const first = devices[0]!;
      await launchDevice(first, syncOrigin);
      const firstPage = first.page!;
      await registerAndLogin(firstPage);
      await firstPage.getByRole('button', { name: '环境管理', exact: true }).click();
      await firstPage.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await firstPage.getByPlaceholder('例如：美区亚马逊-01').fill(PROFILE_NAME);
      await firstPage.getByLabel('启动页面', { exact: true }).fill(origin);
      await firstPage.getByRole('button', { name: '创建环境', exact: true }).click();
      const firstCard = profileCard(firstPage);
      await firstCard.waitFor();

      await firstCard.getByRole('button', { name: '启动', exact: true }).click();
      await firstCard.getByText('● 运行中', { exact: true }).waitFor({ timeout: 60000 });
      first.connection = await chromium.connectOverCDP(`http://127.0.0.1:${first.cdpPort}`);
      const firstContext = first.connection.contexts()[0]!;
      const loginPage = firstContext.pages().find((page) => page.url().startsWith(origin));
      expect(loginPage).toBeDefined();
      await loginPage!.getByRole('button', { name: '登录', exact: true }).click();
      try {
        await loginPage!.getByText('当前登录：alice', { exact: true }).waitFor({ timeout: 15000 });
      } catch (error) {
        if (artifactDir)
          await loginPage!.screenshot({
            path: join(artifactDir, 'debug-first-login.png'),
            fullPage: true,
          });
        throw new Error(
          `首设备登录跳转失败：url=${loginPage!.url()} body=${await loginPage!.locator('body').innerText()}`,
          { cause: error },
        );
      }
      expect(await loginPage!.evaluate(() => localStorage.getItem('shop-user'))).toBe('alice');
      await first.connection.close();
      first.connection = undefined;
      await firstCard.getByRole('button', { name: '停止', exact: true }).click();
      await firstCard.getByText('● 空闲', { exact: true }).waitFor({ timeout: 60000 });

      await firstPage.getByRole('button', { name: '设置', exact: true }).click();
      await firstPage.getByRole('button', { name: '立即同步', exact: true }).click();
      await firstPage.getByText(/同步完成：上传 \d+ 项/).waitFor({ timeout: 30000 });
      await firstPage.getByRole('button', { name: '环境管理', exact: true }).click();
      await firstCard
        .getByRole('button', { name: `登录态版本 ${PROFILE_NAME}`, exact: true })
        .click();
      await firstPage.getByRole('tab', { name: '云端同步', exact: true }).click();
      await firstPage.getByText('云端还没有此环境的版本', { exact: true }).waitFor();
      if (artifactDir)
        await firstPage.screenshot({
          path: join(artifactDir, '00-cloud-empty.png'),
          fullPage: true,
        });
      await firstPage.getByRole('button', { name: '上传当前登录态', exact: true }).click();
      await firstPage
        .getByText('云端登录态已上传，代际 1', { exact: true })
        .waitFor({ timeout: 30000 });
      await firstPage
        .locator('.state-version-item.cloud')
        .getByText('本设备', { exact: true })
        .waitFor();
      if (artifactDir)
        await firstPage.screenshot({
          path: join(artifactDir, '01-cloud-uploaded.png'),
          fullPage: true,
        });

      await stopSyncServer(syncServer);
      syncServer = undefined;
      await firstPage.getByRole('button', { name: '刷新', exact: true }).click();
      await firstPage
        .getByRole('alert')
        .getByText(/无法连接账号与同步服务/)
        .waitFor({ timeout: 15000 });
      expect(await firstPage.locator('.state-version-item.cloud').count()).toBe(1);
      if (artifactDir)
        await firstPage.screenshot({
          path: join(artifactDir, '02-cloud-offline.png'),
          fullPage: true,
        });
      syncServer = await startSyncServer(syncPort, databaseUrl!);
      await firstPage.getByRole('button', { name: '重试', exact: true }).click();
      await firstPage
        .locator('.state-version-item.cloud')
        .getByText('代际 1', { exact: true })
        .waitFor();
      expect(await firstPage.getByRole('alert').count()).toBe(0);
      await firstPage.getByRole('button', { name: '关闭', exact: true }).click();

      const second = devices[1]!;
      await launchDevice(second, syncOrigin);
      const secondPage = second.page!;
      await login(secondPage);
      await secondPage.getByRole('button', { name: '环境管理', exact: true }).click();
      const secondCard = profileCard(secondPage);
      await secondCard.waitFor({ timeout: 30000 });
      await secondCard
        .getByRole('button', { name: `登录态版本 ${PROFILE_NAME}`, exact: true })
        .click();
      await secondPage.getByRole('tab', { name: '云端同步', exact: true }).click();
      const cloudVersion = secondPage.locator('.state-version-item.cloud');
      await cloudVersion.getByText('其他设备', { exact: true }).waitFor({ timeout: 30000 });
      await cloudVersion.getByRole('button', { name: '恢复', exact: true }).click();
      await secondPage.getByText('平台仍可能要求重新登录', { exact: false }).waitFor();
      if (artifactDir)
        await secondPage.screenshot({
          path: join(artifactDir, '03-cloud-restore-confirm.png'),
          fullPage: true,
        });
      await secondPage.getByRole('button', { name: '取消', exact: true }).click();
      expect(await secondPage.getByLabel('确认恢复云端登录态版本').count()).toBe(0);
      await cloudVersion.getByRole('button', { name: '恢复', exact: true }).click();
      await secondPage.getByRole('button', { name: '确认恢复云端版本', exact: true }).click();
      await secondPage
        .getByText('云端登录态已恢复，下次启动环境时生效', { exact: true })
        .waitFor({ timeout: 30000 });
      await secondPage.getByRole('tab', { name: '本机版本', exact: true }).click();
      await secondPage
        .locator('.state-current-card')
        .getByText('1', { exact: true })
        .first()
        .waitFor();
      if (artifactDir)
        await secondPage.screenshot({
          path: join(artifactDir, '04-cloud-restored-local.png'),
          fullPage: true,
        });
      await secondPage.getByRole('button', { name: '关闭', exact: true }).click();

      await secondCard.getByRole('button', { name: '启动', exact: true }).click();
      await secondCard.getByText('● 运行中', { exact: true }).waitFor({ timeout: 60000 });
      second.connection = await chromium.connectOverCDP(`http://127.0.0.1:${second.cdpPort}`);
      const restoredPage = second.connection
        .contexts()[0]!
        .pages()
        .find((page) => page.url().startsWith(origin));
      expect(restoredPage).toBeDefined();
      await restoredPage!.getByText('当前登录：alice', { exact: true }).waitFor({ timeout: 15000 });
      expect(await restoredPage!.evaluate(() => localStorage.getItem('shop-user'))).toBe('alice');
      if (artifactDir)
        await restoredPage!.screenshot({
          path: join(artifactDir, '05-second-device-logged-in.png'),
          fullPage: true,
        });
      await second.connection.close();
      second.connection = undefined;
      await secondCard
        .getByRole('button', { name: `登录态版本 ${PROFILE_NAME}`, exact: true })
        .click();
      await secondPage.getByRole('tab', { name: '云端同步', exact: true }).click();
      await secondPage
        .locator('.state-version-item.cloud')
        .getByText('其他设备', { exact: true })
        .waitFor();
      expect(
        await secondPage.getByRole('button', { name: '上传当前登录态', exact: true }).isDisabled(),
      ).toBe(true);
      expect(
        await secondPage
          .locator('.state-version-item.cloud')
          .getByRole('button', { name: '恢复', exact: true })
          .isDisabled(),
      ).toBe(true);
      await secondPage.getByText('为避免上传旧快照', { exact: false }).waitFor();
      if (artifactDir)
        await secondPage.screenshot({
          path: join(artifactDir, '06-cloud-running-disabled.png'),
          fullPage: true,
        });
      await secondPage
        .getByRole('dialog', { name: `登录态版本 ${PROFILE_NAME}`, exact: true })
        .press('Escape');
      expect(await secondPage.getByRole('dialog').count()).toBe(0);
      await secondCard.getByRole('button', { name: '停止', exact: true }).click();
      await secondCard.getByText('● 空闲', { exact: true }).waitFor({ timeout: 60000 });

      await secondPage.getByRole('button', { name: '设置', exact: true }).click();
      await secondPage.getByRole('button', { name: '退出登录', exact: true }).click();
      await secondPage.getByRole('button', { name: '注册', exact: true }).waitFor();
      await secondPage.getByRole('button', { name: '环境管理', exact: true }).click();
      await secondCard
        .getByRole('button', { name: `登录态版本 ${PROFILE_NAME}`, exact: true })
        .click();
      await secondPage.getByRole('tab', { name: '云端同步', exact: true }).click();
      await secondPage.getByText('登录账号后使用云端同步', { exact: true }).waitFor();
      expect(await secondPage.getByRole('button', { name: '上传当前登录态' }).count()).toBe(0);
      if (artifactDir)
        await secondPage.screenshot({
          path: join(artifactDir, '07-cloud-signed-out.png'),
          fullPage: true,
        });
      await secondPage.getByRole('button', { name: '前往账号与云同步', exact: true }).click();
      await secondPage.locator('.auth-form').getByLabel('邮箱', { exact: true }).waitFor();
      expect(await secondPage.getByRole('dialog').count()).toBe(0);
    } finally {
      for (const device of devices) {
        await device.connection?.close().catch(() => undefined);
        await device.app?.close().catch(() => undefined);
      }
      if (syncServer) await stopSyncServer(syncServer);
      if (site) await new Promise<void>((resolve) => site!.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 300000);
});

async function launchDevice(device: Device, syncOrigin: string): Promise<void> {
  mkdirSync(device.dir, { recursive: true });
  const wrapper = join(device.dir, 'chromium-wrapper.sh');
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${executablePath}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${device.cdpPort} "$@"\n`,
  );
  chmodSync(wrapper, 0o700);
  device.app = await _electron.launch({
    executablePath: electronBinary,
    args: [appRoot, `--user-data-dir=${join(device.dir, 'electron-data')}`],
    cwd: device.dir,
    env: {
      ...process.env,
      SHADOWEDGE_KERNEL_EXECUTABLE: wrapper,
      SHADOWEDGE_KEK: KEK,
      SHADOWEDGE_SERVER_URL: syncOrigin,
    },
  });
  device.page = await device.app.firstWindow();
}

async function registerAndLogin(page: Page): Promise<void> {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '注册', exact: true }).click();
  await page.getByLabel('显示名称', { exact: true }).fill('Cloud State Test');
  await page.getByLabel('邮箱', { exact: true }).fill(EMAIL);
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: '注册账号', exact: true }).click();
  await page.getByText('注册已受理。如果这是新账号，现在可以登录。', { exact: true }).waitFor();
  await login(page);
}

async function login(page: Page): Promise<void> {
  if (await page.getByRole('button', { name: '设置', exact: true }).count()) {
    await page.getByRole('button', { name: '设置', exact: true }).click();
  }
  await page.getByLabel('邮箱', { exact: true }).fill(EMAIL);
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD);
  await page.locator('.auth-form').getByRole('button', { name: '登录', exact: true }).click();
  await page.locator('.sync-account').getByText(EMAIL, { exact: true }).waitFor({ timeout: 30000 });
}

function profileCard(page: Page) {
  return page.locator('article.profile-card').filter({ hasText: PROFILE_NAME });
}

async function startLoginSite(): Promise<Server> {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/login') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'shop_session=alice; Path=/; HttpOnly; SameSite=Lax',
      });
      response.end(
        "<script>localStorage.setItem('shop-user','alice');location.replace('/')</script>",
      );
      return;
    }
    const loggedIn = request.headers.cookie?.includes('shop_session=alice') === true;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      loggedIn
        ? '<!doctype html><title>店铺后台</title><h1>店铺后台</h1><p>当前登录：alice</p>'
        : '<!doctype html><title>店铺登录</title><form action="/login"><button type="submit">登录</button></form>',
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

async function startSyncServer(port: number, database: string): Promise<ChildProcess> {
  const child = spawn(serverBinary, [], {
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: database,
      JWT_SECRET: 'sync-ui-jwt-secret-32-characters',
      SYNC_MASTER_KEY: '66'.repeat(32),
      AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
    },
    stdio: 'ignore',
  });
  await expect
    .poll(
      async () => {
        if (child.exitCode !== null) return false;
        try {
          return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { timeout: 15000, interval: 200 },
    )
    .toBe(true);
  return child;
}

async function stopSyncServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await exited;
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createTcpServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
