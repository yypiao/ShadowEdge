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
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const REPLACEMENT = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

function readCredential(dir: string): Record<string, unknown> {
  const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
  const row = db.prepare('SELECT * FROM account_credentials').get() as Record<string, unknown>;
  db.close();
  return row;
}

describe.skipIf(!SMOKE)('Electron 账号凭据编辑 UI', () => {
  it('保留或替换秘密，支持停用二步验证和取消编辑', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-account-edit-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!, SHADOWEDGE_KEK: '66'.repeat(32) },
      });
      const page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('account-edit-ui');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('account-edit-ui', { exact: true }).waitFor();
      await page.getByRole('button', { name: '账号凭据', exact: true }).click();
      await page.getByRole('button', { name: '新增账号', exact: true }).first().click();
      await page.getByLabel('凭据名称', { exact: true }).fill('原始账号');
      await page.getByLabel('网站 Origin', { exact: true }).fill('https://example.com');
      await page.getByLabel('用户名', { exact: true }).fill('alice@example.com');
      await page.getByLabel('密码', { exact: true }).fill('original-password');
      await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).check();
      await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true }).fill(SECRET);
      await page.getByRole('button', { name: '加密保存', exact: true }).click();
      await page.getByText('已配置二步验证 · 6 位', { exact: true }).waitFor();
      const original = readCredential(dir);

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      expect(await page.getByLabel('凭据名称', { exact: true }).inputValue()).toBe('原始账号');
      expect(await page.getByLabel('密码', { exact: true }).inputValue()).toBe('');
      expect(await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true }).inputValue()).toBe('');
      expect(await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).isChecked()).toBe(true);
      await page.getByLabel('凭据名称', { exact: true }).fill('更新后的账号');
      await page.getByLabel('验证码位数', { exact: true }).selectOption('8');
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-account-editing.png'), fullPage: true });
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.getByText('更新后的账号', { exact: true }).waitFor();
      await page.getByText('已配置二步验证 · 8 位', { exact: true }).waitFor();
      const preserved = readCredential(dir);
      expect(preserved.secret_ciphertext).toBe(original.secret_ciphertext);
      expect(preserved.totp_ciphertext).toBe(original.totp_ciphertext);

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('密码', { exact: true }).fill('replacement-password');
      await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true }).fill(REPLACEMENT);
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.getByText('账号凭据已更新', { exact: true }).last().waitFor();
      const replaced = readCredential(dir);
      expect(replaced.secret_ciphertext).not.toBe(original.secret_ciphertext);
      expect(replaced.totp_ciphertext).not.toBe(original.totp_ciphertext);
      expect(JSON.stringify(replaced)).not.toContain(REPLACEMENT);
      expect(JSON.stringify(replaced)).not.toContain('replacement-password');

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).uncheck();
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.getByText('未配置二步验证', { exact: true }).waitFor();
      const disabled = readCredential(dir);
      expect(disabled.totp_ciphertext).toBeNull();
      expect(disabled.totp_selector).toBeNull();
      expect(disabled.secret_ciphertext).toBe(replaced.secret_ciphertext);

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('凭据名称', { exact: true }).fill('不应保存的名称');
      await page.getByRole('button', { name: '取消编辑', exact: true }).click();
      expect(await page.getByRole('dialog', { name: '编辑账号 更新后的账号', exact: true }).count()).toBe(0);
      await page.getByText('更新后的账号', { exact: true }).waitFor();
      expect(await page.getByText('不应保存的名称', { exact: true }).count()).toBe(0);
      expect(await page.getByText('账号凭据已更新', { exact: true }).count()).toBe(1);
      expect(await page.locator('.toast').count()).toBeLessThanOrEqual(3);
      await page.waitForTimeout(250);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-account-edit-complete.png'), fullPage: true });
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
