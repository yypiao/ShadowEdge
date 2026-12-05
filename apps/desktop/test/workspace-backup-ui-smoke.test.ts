import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const PASSPHRASE = 'workspace ui passphrase';

// 原生文件对话框只在 Electron 主进程打桩；渲染层仍走正式 IPC，不增加测试后门。
describe.skipIf(!SMOKE)('Electron 全工作区备份与恢复 UI', () => {
  it('本地导出、恢复预览、替换确认和账号恢复形成完整闭环', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-workspace-backup-ui-'));
    const backupPath = join(dir, 'workspace-ui.sebackup');
    writeFileSync(backupPath, 'existing file', { mode: 0o644 });
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!, SHADOWEDGE_KEK: '88'.repeat(32) },
      });
      const page = await electronApp.firstWindow();
      await electronApp.evaluate(async ({ dialog }, target) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
      }, backupPath);

      await page.getByLabel('新分组名称').fill('备份分组');
      await page.getByRole('button', { name: '创建分组', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('workspace-ui');
      await page.getByLabel('环境分组', { exact: true }).selectOption({ label: '备份分组' });
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('workspace-ui', { exact: true }).waitFor();

      await page.getByRole('button', { name: '账号凭据', exact: true }).click();
      await page.getByRole('button', { name: '新增账号', exact: true }).first().click();
      await page.getByLabel('凭据名称', { exact: true }).fill('UI 备份账号');
      await page.getByLabel('网站 Origin', { exact: true }).fill('https://example.com');
      await page.getByLabel('用户名', { exact: true }).fill('ui@example.com');
      await page.getByLabel('密码', { exact: true }).fill('ui-account-password');
      await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).check();
      await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true }).fill('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
      await page.getByRole('button', { name: '加密保存', exact: true }).click();
      await page.getByText('已配置二步验证 · 6 位', { exact: true }).waitFor();

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '工作区备份', exact: true }).click();
      expect(await page.getByLabel('同时包含浏览器登录态（可选）', { exact: false }).isChecked()).toBe(false);
      await page.getByLabel('工作区备份口令', { exact: true }).fill(PASSPHRASE);
      await page.getByRole('button', { name: '加密并保存到本机', exact: true }).click();
      await page.getByText('本地加密备份已保存', { exact: true }).waitFor();
      expect(existsSync(backupPath)).toBe(true);
      expect(statSync(backupPath).mode & 0o777).toBe(0o600);
      const ciphertext = readFileSync(backupPath, 'utf8');
      expect(ciphertext).not.toContain('ui-account-password');
      expect(ciphertext).not.toContain('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-workspace-backup-saved.png'), fullPage: true });
      await page.getByRole('button', { name: '完成', exact: true }).click();

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('编辑环境名称').fill('workspace-ui-modified');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.getByText('workspace-ui-modified', { exact: true }).waitFor();
      await page.getByRole('button', { name: '账号凭据', exact: true }).click();
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '删除凭据 UI 备份账号', exact: true }).click();
      await page.getByText('还没有平台账号', { exact: true }).waitFor();

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '工作区备份', exact: true }).click();
      await page.getByRole('button', { name: '恢复工作区', exact: true }).click();
      await page.getByLabel('工作区备份口令', { exact: true }).fill(PASSPHRASE);
      await page.getByRole('button', { name: '选择备份并预览', exact: true }).click();
      await page.getByText('备份内容预览', { exact: true }).waitFor();
      await page.getByText('不含登录态', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: '确认替换并恢复', exact: true }).isDisabled()).toBe(true);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-workspace-restore-preview.png'), fullPage: true });
      await page.getByLabel('我已备份，并确认用此文件替换当前工作区', { exact: true }).check();
      await page.getByRole('button', { name: '确认替换并恢复', exact: true }).click();
      await page.getByText('workspace-ui', { exact: true }).waitFor();
      expect(await page.getByText('workspace-ui-modified', { exact: true }).count()).toBe(0);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-workspace-restored.png'), fullPage: true });

      await page.getByRole('button', { name: '账号凭据', exact: true }).click();
      await page.getByText('UI 备份账号', { exact: true }).waitFor();
      await page.getByText('已配置二步验证 · 6 位', { exact: true }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '03-workspace-account-restored.png'), fullPage: true });

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const profile = db.prepare('SELECT name FROM profiles WHERE deleted_at IS NULL').get() as { name: string };
      const accountCount = db.prepare('SELECT COUNT(*) AS count FROM account_credentials WHERE deleted_at IS NULL').get() as { count: number };
      const groupCount = db.prepare('SELECT COUNT(*) AS count FROM profile_groups').get() as { count: number };
      db.close();
      expect(profile.name).toBe('workspace-ui');
      expect(accountCount.count).toBe(1);
      expect(groupCount.count).toBe(1);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
