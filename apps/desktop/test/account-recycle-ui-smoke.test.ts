import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!SMOKE)('Electron 账号凭据回收站 UI', () => {
  it('取消删除、恢复凭据和永久删除都有明确安全边界', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-account-recycle-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!, SHADOWEDGE_KEK: '99'.repeat(32) },
      });
      const page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('account-recycle-ui');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('account-recycle-ui', { exact: true }).waitFor();
      await page.getByRole('button', { name: '账号凭据', exact: true }).click();
      await page.getByRole('button', { name: '新增账号', exact: true }).first().click();
      await page.getByLabel('凭据名称', { exact: true }).fill('回收测试账号');
      await page.getByLabel('网站 Origin', { exact: true }).fill('https://example.com');
      await page.getByLabel('用户名', { exact: true }).fill('alice@example.com');
      await page.getByLabel('密码', { exact: true }).fill('recycle-password');
      await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).check();
      await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true })
        .fill('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
      await page.getByRole('button', { name: '加密保存', exact: true }).click();
      await page.getByText('已配置二步验证 · 6 位', { exact: true }).waitFor();

      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('移入回收站');
        await dialog.dismiss();
      });
      await page.getByRole('button', { name: '删除凭据 回收测试账号', exact: true }).click();
      await page.getByRole('button', { name: '凭据列表 (1)', exact: true }).waitFor();
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('密码和二步验证配置会保留');
        await dialog.accept();
      });
      await page.getByRole('button', { name: '删除凭据 回收测试账号', exact: true }).click();
      await page.getByRole('button', { name: '回收站 (1)', exact: true }).click();
      await page.getByText('移入时间：', { exact: false }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-account-trash.png'), fullPage: true });

      await page.getByRole('button', { name: '恢复凭据', exact: true }).click();
      await page.getByText('凭据「回收测试账号」已恢复', { exact: true }).waitFor();
      await page.getByRole('button', { name: '凭据列表 (1)', exact: true }).click();
      await page.getByText('已配置二步验证 · 6 位', { exact: true }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-account-restored.png'), fullPage: true });

      page.once('dialog', async (dialog) => dialog.accept());
      await page.getByRole('button', { name: '删除凭据 回收测试账号', exact: true }).click();
      await page.getByRole('button', { name: '回收站 (1)', exact: true }).click();
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('此操作无法撤销');
        await dialog.dismiss();
      });
      await page.getByRole('button', { name: '永久删除', exact: true }).click();
      await page.getByRole('button', { name: '恢复凭据', exact: true }).waitFor();
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('永久删除凭据');
        await dialog.accept();
      });
      await page.getByRole('button', { name: '永久删除', exact: true }).click();
      await page.getByText('回收站为空', { exact: true }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-account-trash-empty.png'), fullPage: true });

      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const count = db.prepare('SELECT COUNT(*) AS count FROM account_credentials').get() as { count: number };
      const actions = db.prepare("SELECT action FROM audit_local WHERE action LIKE 'account:%' ORDER BY seq").all();
      db.close();
      expect(count.count).toBe(0);
      expect(actions.map((row) => (row as { action: string }).action)).toEqual(expect.arrayContaining([
        'account:delete', 'account:restore', 'account:deletePermanently',
      ]));
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
