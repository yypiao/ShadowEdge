import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!SMOKE)('Electron 跨环境平台账号总览 UI', () => {
  it('账号类型、标签、登录态、搜索和组合筛选完整可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-account-workspace-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    const createProfile = async (name: string) => {
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill(name);
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.locator('article.profile-card').filter({ hasText: name }).waitFor();
    };
    const createAccount = async (input: {
      label: string;
      profile: string;
      kind: string;
      origin: string;
      username: string;
      password: string;
      tags: string;
    }) => {
      await page.getByRole('button', { name: '新增账号', exact: true }).first().click();
      const dialog = page.getByRole('dialog', { name: '新增平台账号', exact: true });
      await dialog.getByLabel('凭据名称', { exact: true }).fill(input.label);
      await dialog.getByLabel('所属环境', { exact: true }).selectOption({ label: input.profile });
      await dialog.getByLabel('账号类型', { exact: true }).selectOption(input.kind);
      await dialog.getByLabel('标签（用逗号分隔）', { exact: true }).fill(input.tags);
      await dialog.getByLabel('网站 Origin', { exact: true }).fill(input.origin);
      await dialog.getByLabel('用户名', { exact: true }).fill(input.username);
      await dialog.getByLabel('密码', { exact: true }).fill(input.password);
      await dialog.getByRole('button', { name: '加密保存', exact: true }).click();
      await page.locator('.account-workspace-card').filter({ hasText: input.label }).waitFor();
    };

    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!, SHADOWEDGE_KEK: '99'.repeat(32) },
      });
      page = await electronApp.firstWindow();
      await createProfile('shop-us');
      const shopCard = page.locator('article.profile-card').filter({ hasText: 'shop-us' });
      await shopCard.getByRole('button', { name: '启动', exact: true }).click();
      await shopCard.getByText('● 运行中', { exact: true }).waitFor({ timeout: 60000 });
      await shopCard.getByRole('button', { name: '停止', exact: true }).click();
      await shopCard.getByRole('button', { name: '启动', exact: true }).waitFor({ timeout: 60000 });
      await createProfile('mail-backup');
      await page.getByRole('button', { name: '账号凭据', exact: true }).click();

      await page.getByRole('button', { name: '新增账号', exact: true }).first().click();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-account-create-dialog.png'), fullPage: true });
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await createAccount({
        label: '亚马逊主账号', profile: 'shop-us', kind: 'ecommerce', origin: 'https://seller.example.com',
        username: 'alice@example.com', password: 'shop-password-must-not-leak', tags: '主账号, 美区',
      });
      await createAccount({
        label: '备用邮箱', profile: 'mail-backup', kind: 'email', origin: 'https://mail.example.com',
        username: 'bob@example.com', password: 'mail-password-must-not-leak', tags: '备用',
      });
      expect(await page.locator('.account-workspace-card').count()).toBe(2);
      const shopAccount = page.locator('.account-workspace-card').filter({ hasText: '亚马逊主账号' });
      await shopAccount.getByText('登录态备份', { exact: false }).waitFor();
      await shopAccount.getByText('电商后台', { exact: true }).waitFor();
      await shopAccount.getByText('主账号', { exact: true }).waitFor();
      const mailAccount = page.locator('.account-workspace-card').filter({ hasText: '备用邮箱' });
      await mailAccount.getByText('尚未保存登录态', { exact: true }).waitFor();
      expect(await mailAccount.getByRole('button', { name: '填充', exact: true }).isDisabled()).toBe(true);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-account-workspace-overview.png'), fullPage: true });

      await page.getByLabel('搜索账号', { exact: true }).fill('主账号');
      expect(await page.locator('.account-workspace-card').count()).toBe(1);
      await page.locator('.account-workspace-card').getByText('亚马逊主账号', { exact: true }).waitFor();
      expect(await page.getByText('备用邮箱', { exact: true }).count()).toBe(0);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-account-workspace-search.png'), fullPage: true });
      await page.getByRole('button', { name: '清除筛选', exact: true }).first().click();

      await page.getByLabel('筛选账号类型', { exact: true }).selectOption('email');
      expect(await page.locator('.account-workspace-card').count()).toBe(1);
      await page.locator('.account-workspace-card').getByText('备用邮箱', { exact: true }).waitFor();
      await page.getByRole('button', { name: '清除筛选', exact: true }).first().click();
      await page.getByLabel('筛选所属环境', { exact: true }).selectOption({ label: 'mail-backup' });
      expect(await page.locator('.account-workspace-card').count()).toBe(1);
      await page.locator('.account-workspace-card').getByText('备用邮箱', { exact: true }).waitFor();
      await page.getByRole('button', { name: '清除筛选', exact: true }).first().click();
      expect(await page.locator('.account-workspace-card').count()).toBe(2);
      expect(await page.locator('body').innerText()).not.toContain('shop-password-must-not-leak');
      expect(await page.locator('body').innerText()).not.toContain('mail-password-must-not-leak');

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare('SELECT label,kind,tags_json,secret_ciphertext FROM account_credentials ORDER BY label').all() as Array<Record<string, unknown>>;
      db.close();
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.label === '亚马逊主账号')).toMatchObject({ kind: 'ecommerce', tags_json: '["主账号","美区"]' });
      expect(rows.find((row) => row.label === '备用邮箱')).toMatchObject({ kind: 'email', tags_json: '["备用"]' });
      expect(JSON.stringify(rows)).not.toContain('shop-password-must-not-leak');
      expect(JSON.stringify(rows)).not.toContain('mail-password-must-not-leak');
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);
});
