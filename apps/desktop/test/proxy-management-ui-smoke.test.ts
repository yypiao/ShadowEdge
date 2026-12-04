import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE_PROXY_ID, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!SMOKE)('Electron 主备代理管理 UI', () => {
  it('代理明文编辑、环境主备前置配置与清空、加密落库形成完整闭环', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-management-ui-'));
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!,
          SHADOWEDGE_KEK: '55'.repeat(32),
        },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '代理', exact: true }).click();

      const createProxy = async (label: string, port: number, password: string) => {
        await page.getByRole('button', { name: '新建代理', exact: true }).click();
        await page.getByLabel('代理名称', { exact: true }).fill(label);
        await page.getByLabel('代理主机', { exact: true }).fill('127.0.0.1');
        await page.getByLabel('代理端口', { exact: true }).fill(String(port));
        await page.getByLabel('代理用户名', { exact: true }).fill('ui-user');
        await page.getByLabel('代理密码', { exact: true }).fill(password);
        await page.getByRole('button', { name: '创建代理', exact: true }).click();
        await page.getByText(label, { exact: true }).waitFor();
      };
      await createProxy('local-proxy', 18079, 'local-secret');
      await createProxy('main-proxy', 18080, 'main-secret');
      await createProxy('backup-proxy', 18081, 'backup-secret');
      const upstreamOption = 'local-proxy · http://127.0.0.1:18079';

      const mainCard = page.locator('div').filter({ hasText: 'main-proxy' }).filter({ has: page.getByRole('button', { name: '编辑', exact: true }) }).last();
      await mainCard.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByText('前置代理请在环境中分别为主代理和备用代理配置。', { exact: true }).waitFor();
      await expect.poll(() => page.getByLabel('代理密码', { exact: true }).inputValue()).toBe('main-secret');
      await page.getByLabel('代理密码', { exact: true }).fill('main-secret-updated');
      expect(await page.getByLabel('前置代理', { exact: true }).count()).toBe(0);
      await page.getByRole('button', { name: '保存代理修改', exact: true }).click();
      await mainCard.getByRole('button', { name: '编辑', exact: true }).click();
      await expect.poll(() => page.getByLabel('代理密码', { exact: true }).inputValue()).toBe('main-secret-updated');
      expect(await page.getByLabel('前置代理', { exact: true }).count()).toBe(0);
      await page.getByRole('button', { name: '取消', exact: true }).click();

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      expect(await page.getByLabel('主代理', { exact: true }).inputValue()).toBe(DEFAULT_PROFILE_PROXY_ID);
      expect(await page.getByLabel('备用代理', { exact: true }).inputValue()).toBe(LOCAL_BACKUP_PROXY_ID);
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('proxy-ui-profile');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.locator('article').filter({ hasText: 'proxy-ui-profile' }).waitFor();
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      expect(await page.getByLabel('编辑环境代理', { exact: true }).locator('option').allTextContents())
        .toContain('本地代理（系统自动发现）');
      await page.getByLabel('编辑环境代理', { exact: true }).selectOption({ label: 'main-proxy · 127.0.0.1:18080' });
      await page.getByLabel('编辑主代理前置', { exact: true }).selectOption({ label: upstreamOption });
      await page.getByLabel('编辑备用代理', { exact: true }).selectOption({ label: 'backup-proxy · 127.0.0.1:18081' });
      await page.getByLabel('编辑备用代理前置', { exact: true }).selectOption({ label: upstreamOption });
      for (const label of ['编辑环境代理', '编辑备用代理', '编辑主代理前置', '编辑备用代理前置']) {
        expect(await page.getByLabel(label, { exact: true }).locator('option').allTextContents())
          .toContain('本地代理（系统自动发现）');
      }
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.locator('article').filter({ hasText: '备用：backup-proxy' }).waitFor();
      const routedProfile = page.locator('article').filter({ hasText: 'proxy-ui-profile' });
      await routedProfile.locator('summary').filter({ hasText: '固定资源分流' }).click();
      await routedProfile.getByLabel('固定备用资源主机名', { exact: true }).fill('CDN.Example.COM.');
      await routedProfile.getByRole('button', { name: '添加固定备用', exact: true }).click();
      await routedProfile.getByText('cdn.example.com:443 · 手动确认', { exact: true }).waitFor();
      const profileCard = page.locator('article').filter({ hasText: 'proxy-ui-profile' });
      const primaryLine = profileCard.locator('.proxy-line-card[data-kind="primary"]');
      const backupLine = profileCard.locator('.proxy-line-card[data-kind="backup"]');
      await primaryLine.locator('summary').click();
      await backupLine.locator('summary').click();
      await primaryLine.getByText('主线路', { exact: true }).waitFor();
      await primaryLine.getByText('前置', { exact: true }).waitFor();
      await primaryLine.getByText('local-proxy', { exact: true }).waitFor();
      await primaryLine.getByText('main-proxy', { exact: true }).waitFor();
      await primaryLine.getByText('127.0.*.*:18080', { exact: true }).waitFor();
      await backupLine.getByText('备用线路', { exact: true }).waitFor();
      await backupLine.getByText('local-proxy', { exact: true }).waitFor();
      await backupLine.getByText('127.0.*.*:18081', { exact: true }).waitFor();
      await profileCard.getByRole('button', { name: '全量检测线路', exact: true }).waitFor();
      await page.getByLabel('全选环境').check();
      await page.getByRole('button', { name: '批量检测 (1)', exact: true }).click();
      await page.getByText('批量线路检测：完成 1 个，线路异常 1 个，检测失败 0 个', { exact: true })
        .waitFor({ timeout: 150000 });
      await primaryLine.getByText('链路不可用', { exact: true }).waitFor();
      await backupLine.getByText('链路不可用', { exact: true }).waitFor();
      await primaryLine.getByText('不可用', { exact: true }).waitFor();
      await backupLine.getByText('不可用', { exact: true }).waitFor();
      await page.getByLabel('全选环境').uncheck();

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('编辑备用代理', { exact: true }).selectOption(LOCAL_BACKUP_PROXY_ID);
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await profileCard.getByText('备用：本地代理', { exact: false }).waitFor();
      await backupLine.getByText('本地代理', { exact: true }).first().waitFor();
      await backupLine.getByText('local-proxy', { exact: true }).waitFor();
      await backupLine.getByText('系统自动发现', { exact: true }).last().waitFor();
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      expect(await page.getByLabel('编辑备用代理', { exact: true }).inputValue()).toBe(LOCAL_BACKUP_PROXY_ID);
      await page.getByLabel('编辑备用代理', { exact: true }).selectOption({ label: 'backup-proxy · 127.0.0.1:18081' });
      await page.getByLabel('编辑备用代理前置', { exact: true }).selectOption({ label: upstreamOption });
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await profileCard.getByText('备用：backup-proxy', { exact: false }).waitFor();

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('编辑备用代理', { exact: true }).selectOption('');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      expect(await page.getByLabel('编辑备用代理', { exact: true }).inputValue()).toBe('');
      await page.getByLabel('编辑备用代理', { exact: true }).selectOption({ label: 'backup-proxy · 127.0.0.1:18081' });
      await page.getByLabel('编辑备用代理前置', { exact: true }).selectOption({ label: upstreamOption });
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.locator('article').filter({ hasText: '备用：backup-proxy' }).waitFor();

      await page.getByRole('button', { name: '代理', exact: true }).click();
      const backupCard = page.locator('div').filter({ hasText: 'backup-proxy' }).filter({ has: page.getByRole('button', { name: '复制', exact: true }) }).last();
      await backupCard.getByRole('button', { name: '复制', exact: true }).click();
      await page.getByText('backup-proxy 副本', { exact: true }).waitFor();
      const copiedCard = page.locator('div').filter({ hasText: 'backup-proxy 副本' }).filter({ has: page.getByRole('button', { name: '编辑', exact: true }) }).last();
      await copiedCard.getByRole('button', { name: '编辑', exact: true }).click();
      await expect.poll(() => page.getByLabel('代理密码', { exact: true }).inputValue()).toBe('backup-secret');
      await page.getByRole('button', { name: '取消', exact: true }).click();

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('proxy-ui-local-create');
      await page.getByLabel('主代理', { exact: true }).selectOption(LOCAL_BACKUP_PROXY_ID);
      expect(await page.getByLabel('主代理', { exact: true }).inputValue()).toBe(LOCAL_BACKUP_PROXY_ID);
      await page.getByLabel('主代理前置', { exact: true }).selectOption({ label: upstreamOption });
      expect(await page.getByLabel('备用代理', { exact: true }).locator(`option[value="${LOCAL_BACKUP_PROXY_ID}"]`).count()).toBe(0);
      await page.getByLabel('主代理', { exact: true }).selectOption({ label: 'main-proxy · http://127.0.0.1:18080' });
      await page.getByLabel('备用代理', { exact: true }).selectOption(LOCAL_BACKUP_PROXY_ID);
      await page.getByLabel('备用代理前置', { exact: true }).selectOption({ label: upstreamOption });
      await page.getByText('主代理失败时经本机代理访问，不会直连，无需填写地址。', { exact: true }).waitFor();
      expect(await page.getByLabel('备用代理', { exact: true }).inputValue()).toBe(LOCAL_BACKUP_PROXY_ID);
      await page.getByRole('button', { name: '取消', exact: true }).click();

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const profile = db.prepare(`SELECT p.backup_proxy_id, p.proxy_failover_enabled, x.label
        FROM profiles p JOIN proxies x ON x.id = p.backup_proxy_id WHERE p.name = 'proxy-ui-profile'`).get();
      expect(profile).toMatchObject({ label: 'backup-proxy', proxy_failover_enabled: 1 });
      const chained = db.prepare(`SELECT x.label, l.label AS upstream_label
        FROM profiles p
        JOIN proxies x ON x.id IN (p.proxy_id, p.backup_proxy_id)
        JOIN proxies l ON l.id = CASE WHEN x.id = p.proxy_id THEN p.proxy_upstream_id ELSE p.backup_proxy_upstream_id END
        WHERE p.name = 'proxy-ui-profile' ORDER BY x.label`).all();
      expect(chained).toEqual([
        { label: 'backup-proxy', upstream_label: 'local-proxy' },
        { label: 'main-proxy', upstream_label: 'local-proxy' },
      ]);
      expect(db.prepare('SELECT id FROM proxies WHERE upstream_id IS NOT NULL').all()).toEqual([]);
      const resourceRoute = db.prepare(`SELECT scheme, host, port, mode, source FROM profile_proxy_resource_routes
        WHERE profile_id = (SELECT id FROM profiles WHERE name = 'proxy-ui-profile')`).get();
      expect(resourceRoute).toMatchObject({
        scheme: 'https', host: 'cdn.example.com', port: 443, mode: 'backup-only', source: 'manual',
      });
      const secrets = db.prepare('SELECT label, secret_ciphertext, secret_wrapped_key, secret_iv FROM proxies').all();
      expect(secrets).toHaveLength(4);
      for (const row of secrets) {
        expect(JSON.stringify(row)).not.toContain('main-secret');
        expect(JSON.stringify(row)).not.toContain('backup-secret');
      }
      db.close();

      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!,
          SHADOWEDGE_KEK: '55'.repeat(32),
        },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      const reopenedProfile = page.locator('article').filter({ hasText: 'proxy-ui-profile' });
      await reopenedProfile.locator('summary').filter({ hasText: '固定资源分流' }).click();
      await reopenedProfile.getByText('cdn.example.com:443 · 手动确认', { exact: true }).waitFor();
      await electronApp.close();
      electronApp = undefined;
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
