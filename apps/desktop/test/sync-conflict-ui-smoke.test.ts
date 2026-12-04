import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';
import type { ConfigurationBinding, SyncObject, SyncObjectInput } from '@shadowedge/core';
import { getRow, openDatabase } from '../src/main/services/db.js';

const UI_SMOKE = process.env.SHADOWEDGE_SYNC_CONFLICT_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const EMAIL = 'sync-conflict-ui@example.com';
const PASSWORD = 'conflict-test-password';
const NOW = '2026-12-03T09:00:00.000Z';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';

let electronApp: ElectronApplication | undefined;
let server: FakeSyncServer | undefined;
let root: string | undefined;

afterEach(async () => {
  await electronApp?.close().catch(() => undefined);
  electronApp = undefined;
  await server?.close();
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe.skipIf(!UI_SMOKE)('账号同步冲突处理真实页面', () => {
  it('离线查看冲突、失败重试、取消确认，并分别保留云端和本地版本', async () => {
    root = mkdtempSync(join(tmpdir(), 'shadowedge-sync-conflict-ui-'));
    const dataDir = join(root, 'electron-data');
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    server = await startFakeSyncServer();

    electronApp = await _electron.launch({
      executablePath: electronBinary,
      args: [appRoot, `--user-data-dir=${dataDir}`],
      cwd: root,
      env: {
        ...process.env,
        SHADOWEDGE_KEK: '44'.repeat(32),
        SHADOWEDGE_SERVER_URL: server.origin,
        SHADOWEDGE_INSECURE_SECRET_STORE: '1',
      },
    });
    const page = await electronApp.firstWindow();
    await resizeWindow(electronApp, 1440, 900);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await login(page);
    await page.getByText(/最近同步/).waitFor({ timeout: 30000 });

    await createProfile(page, '冲突 A 初稿');
    await createProfile(page, '冲突 B 初稿');
    await syncNow(page);
    server.acceptPush = false;

    await renameProfile(page, '冲突 A 初稿', '冲突 A 云端');
    await renameProfile(page, '冲突 B 初稿', '冲突 B 云端');
    server.acceptPush = true;
    server.blockNextPush();
    await syncNow(page);
    expect(server.acceptPush).toBe(false);

    await renameProfile(page, '冲突 A 云端', '冲突 A 本地');
    await renameProfile(page, '冲突 B 云端', '冲突 B 本地');
    const profileIds = makeRevisionsStale(dataDir, ['冲突 A 本地', '冲突 B 本地']);
    server.acceptPush = false;
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '立即同步', exact: true }).click();
    await page.getByText('2 项配置需要选择保留版本', { exact: false }).waitFor({ timeout: 30000 });
    expect(await page.locator('.sync-conflict-item').count()).toBe(0);
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-conflict-entry.png'), fullPage: true });

    server.online = false;
    await page.getByRole('button', { name: '立即同步', exact: true }).click();
    await page.getByRole('alert').getByText(/同步服务暂不可用|无法连接账号与同步服务/).waitFor({ timeout: 15000 });

    const rawA = corruptFirstConflict(dataDir, profileIds[0]!);
    await page.getByRole('button', { name: '查看并解决', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '处理同步冲突' });
    await dialog.waitFor();
    await dialog.getByText('暂时无法读取冲突详情', { exact: true }).waitFor();
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-conflict-load-error.png'), fullPage: true });
    restoreConflict(dataDir, profileIds[0]!, rawA);
    await dialog.getByRole('button', { name: '重试', exact: true }).click();
    await dialog.locator('.sync-conflict-item').nth(1).waitFor();
    expect(await dialog.locator('.sync-conflict-item').count()).toBe(2);
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '03-conflict-list-offline.png'), fullPage: true });
    await resizeWindow(electronApp, 1080, 680);
    await expectNoHorizontalOverflow(page);
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '03b-conflict-list-1080x680.png'), fullPage: true });
    await resizeWindow(electronApp, 1440, 900);

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '查看并解决', exact: true }).click();
    await page.getByRole('dialog', { name: '处理同步冲突' }).waitFor();

    const itemA = dialog.locator('.sync-conflict-item').filter({ hasText: '冲突 A 本地' });
    await itemA.getByRole('button', { name: '使用云端版本', exact: true }).click();
    await page.getByRole('dialog', { name: '确认冲突处理方式' }).getByText('使用云端版本覆盖本机？', { exact: true }).waitFor();
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '04-remote-confirm.png'), fullPage: true });
    await page.getByRole('button', { name: '返回选择', exact: true }).click();
    await itemA.getByRole('button', { name: '使用云端版本', exact: true }).click();
    await page.getByRole('button', { name: '确认覆盖本机配置', exact: true }).click();
    await expectCount(dialog.locator('.sync-conflict-item'), 1);
    await dialog.getByText('冲突 B 本地', { exact: false }).waitFor();
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '05-one-conflict-left.png'), fullPage: true });

    const itemB = dialog.locator('.sync-conflict-item').filter({ hasText: '冲突 B 本地' });
    await itemB.getByRole('button', { name: '保留本地版本', exact: true }).click();
    await page.getByRole('button', { name: '确认保留本地版本', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15000 });
    await page.getByText('全部冲突已处理', { exact: false }).waitFor();
    await expect.poll(async () => page.locator('.sync-stats > div').filter({ hasText: '冲突' }).locator('strong').innerText())
      .toBe('0');
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '06-conflicts-resolved.png'), fullPage: true });

    server.online = true;
    server.acceptPush = true;
    await page.getByRole('button', { name: '立即同步', exact: true }).click();
    await page.getByText(/同步完成：上传 \d+ 项，下载 0 项/).waitFor({ timeout: 30000 });
    await page.getByText('无法连接账号与同步服务', { exact: false }).waitFor({ state: 'hidden' });
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '07-synced.png'), fullPage: true });

    await page.getByRole('button', { name: '环境管理', exact: true }).click();
    await profileCard(page, '冲突 A 云端').waitFor({ timeout: 15000 });
    await profileCard(page, '冲突 B 本地').waitFor({ timeout: 15000 });
    expect(await profileCard(page, '冲突 A 本地').count()).toBe(0);
    expect(await profileCard(page, '冲突 B 云端').count()).toBe(0);
    if (artifactDir) await page.screenshot({ path: join(artifactDir, '08-final-profiles.png'), fullPage: true });
  }, 240000);
});

async function login(page: Page): Promise<void> {
  const auth = page.locator('.sync-auth');
  await auth.getByLabel('邮箱', { exact: true }).fill(EMAIL);
  await auth.getByLabel('密码', { exact: true }).fill(PASSWORD);
  await auth.locator('.auth-form').getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '退出登录', exact: true }).waitFor({ timeout: 30000 });
}

async function createProfile(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: '环境管理', exact: true }).click();
  await page.getByRole('button', { name: '+ 新建 / 批量创建', exact: true }).click();
  await page.getByPlaceholder('例如：美区亚马逊-01').fill(name);
  await page.getByRole('button', { name: '创建环境', exact: true }).click();
  await profileCard(page, name).waitFor({ timeout: 20000 });
}

async function renameProfile(page: Page, oldName: string, newName: string): Promise<void> {
  await page.getByRole('button', { name: '环境管理', exact: true }).click();
  const card = profileCard(page, oldName);
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: '编辑环境' });
  await dialog.getByLabel('编辑环境名称', { exact: true }).fill(newName);
  await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await profileCard(page, newName).waitFor({ timeout: 15000 });
}

async function syncNow(page: Page): Promise<void> {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '立即同步', exact: true }).click();
  await page.getByText(/同步完成：上传 \d+ 项，下载 \d+ 项/).waitFor({ timeout: 30000 });
}

function profileCard(page: Page, name: string) {
  return page.locator('article.profile-card').filter({ hasText: name });
}

function makeRevisionsStale(dataDir: string, names: string[]): string[] {
  const database = openDatabase(join(dataDir, 'shadowedge.db'));
  try {
    const ids = names.map((name) => {
      const row = getRow<{ id: string }>(database.db, 'SELECT id FROM profiles WHERE name=?', name);
      if (!row) throw new Error(`未找到测试环境：${name}`);
      database.db.prepare('UPDATE sync_resource_state SET revision=1 WHERE resource_type=? AND resource_id=?')
        .run('profile', row.id);
      return row.id;
    });
    return ids;
  } finally { database.close(); }
}

function corruptFirstConflict(dataDir: string, profileId: string): string {
  const database = openDatabase(join(dataDir, 'shadowedge.db'));
  try {
    const row = getRow<{ remote_object: string }>(database.db,
      'SELECT remote_object FROM sync_conflicts WHERE resource_type=? AND resource_id=?', 'profile', profileId);
    if (!row) throw new Error('未找到待破坏的冲突记录');
    database.db.prepare('UPDATE sync_conflicts SET remote_object=? WHERE resource_type=? AND resource_id=?')
      .run('{broken-json', 'profile', profileId);
    return row.remote_object;
  } finally { database.close(); }
}

function restoreConflict(dataDir: string, profileId: string, raw: string): void {
  const database = openDatabase(join(dataDir, 'shadowedge.db'));
  try {
    database.db.prepare('UPDATE sync_conflicts SET remote_object=? WHERE resource_type=? AND resource_id=?')
      .run(raw, 'profile', profileId);
  } finally { database.close(); }
}

async function expectCount(locator: ReturnType<Page['locator']>, count: number): Promise<void> {
  await expect.poll(() => locator.count(), { timeout: 10000 }).toBe(count);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(hasOverflow).toBe(false);
}

async function resizeWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => {
    const current = BrowserWindow.getAllWindows()[0];
    current?.setSize(size.width, size.height);
    current?.center();
  }, { width, height });
}

interface FakeSyncServer {
  origin: string;
  online: boolean;
  acceptPush: boolean;
  blockNextPush: () => void;
  close: () => Promise<void>;
}

async function startFakeSyncServer(): Promise<FakeSyncServer> {
  let online = true;
  let acceptPush = true;
  let blockNextPush = false;
  let initialized = false;
  let sequence = 0;
  let binding: ConfigurationBinding | undefined;
  const objects: SyncObject[] = [];
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      sendJson(response, 500, { code: 'E_INTERNAL', message: error instanceof Error ? error.message : String(error) });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = request.method ?? 'GET';
    if (method === 'POST' && url.pathname === '/v1/auth/login') {
      sendJson(response, 200, {
        session: {
          user: { id: USER_ID, email: EMAIL, displayName: 'Conflict UI', status: 'active', createdAt: NOW, updatedAt: NOW },
          workspace: { id: WORKSPACE_ID, ownerUserId: USER_ID, createdAt: NOW },
          deviceId: DEVICE_ID, accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        accessToken: 'conflict-access-token', refreshToken: 'conflict-refresh-token',
      });
      return;
    }
    if (url.pathname.startsWith('/v1/personal-sync') && !online) {
      sendJson(response, 503, { code: 'E_SYNC_UNAVAILABLE', message: '同步服务暂不可用', retryable: true });
      return;
    }
    if (method === 'GET' && url.pathname === '/v1/personal-sync/state') {
      sendJson(response, 200, initialized
        ? { keyStatus: 'ready', keyMode: 'recovery', latestChangeSeq: sequence }
        : { keyStatus: 'not-initialized', keyMode: 'recovery', latestChangeSeq: 0 });
      return;
    }
    if (method === 'PUT' && url.pathname === '/v1/personal-sync/devices/current') {
      initialized = true;
      sendJson(response, 200, { keyStatus: 'ready', keyMode: 'recovery', latestChangeSeq: sequence });
      return;
    }
    if (method === 'POST' && url.pathname === '/v1/personal-sync/bindings') {
      const body = await readJson<{ manifestHash: string; resourceCounts: ConfigurationBinding['resourceCounts'] }>(request);
      binding = {
        id: '44444444-4444-4444-8444-444444444444', userId: USER_ID, workspaceId: WORKSPACE_ID,
        localWorkspaceId: '55555555-5555-4555-8555-555555555555', deviceId: DEVICE_ID,
        idempotencyKey: '66666666-6666-4666-8666-666666666666', configSchemaVersion: 1,
        manifestHash: body.manifestHash, resourceCounts: body.resourceCounts,
        status: 'bound', createdAt: NOW, confirmedAt: NOW,
      };
      sendJson(response, 200, binding);
      return;
    }
    if (method === 'POST' && /\/bindings\/[^/]+\/confirm$/.test(url.pathname)) {
      sendJson(response, 200, binding);
      return;
    }
    if (method === 'POST' && url.pathname === '/v1/personal-sync/snapshots') {
      sendJson(response, 200, { snapshotId: '77777777-7777-4777-8777-777777777777' });
      return;
    }
    if (method === 'POST' && /\/snapshots\/[^/]+\/commit$/.test(url.pathname)) {
      sendJson(response, 200, { latestChangeSeq: sequence });
      return;
    }
    if (method === 'GET' && url.pathname === '/v1/personal-sync/changes') {
      sendJson(response, 200, { objects, nextChangeSeq: sequence, hasMore: false });
      return;
    }
    if (method === 'POST' && url.pathname === '/v1/personal-sync/changes') {
      if (!acceptPush) {
        sendJson(response, 503, { code: 'E_SYNC_UNAVAILABLE', message: '测试暂停上传', retryable: true });
        return;
      }
      const body = await readJson<{ objects: SyncObjectInput[] }>(request);
      for (const input of body.objects) {
        sequence += 1;
        const { baseChangeSeq: _baseChangeSeq, ...object } = input;
        objects.push({ ...object, changeSeq: sequence });
      }
      sendJson(response, 200, { latestChangeSeq: sequence });
      if (blockNextPush) {
        acceptPush = false;
        blockNextPush = false;
      }
      return;
    }
    sendJson(response, 404, { code: 'E_NOT_FOUND', message: `未实现：${method} ${url.pathname}` });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    get online() { return online; },
    set online(value: boolean) { online = value; },
    get acceptPush() { return acceptPush; },
    set acceptPush(value: boolean) { acceptPush = value; },
    blockNextPush: () => { blockNextPush = true; },
    close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
