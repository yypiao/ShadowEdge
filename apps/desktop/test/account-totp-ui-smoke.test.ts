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
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe.skipIf(!SMOKE)('Electron 账号二步验证 UI', () => {
  it('拒绝无效密钥，加密保存有效配置且页面不回显密钥', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-account-totp-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!, SHADOWEDGE_KEK: '55'.repeat(32) },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('totp-ui');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('totp-ui', { exact: true }).waitFor();
      await page.getByRole('button', { name: '账号', exact: true }).click();
      await page.getByLabel('凭据名称', { exact: true }).fill('Amazon 主账号');
      await page.getByLabel('网站 Origin', { exact: true }).fill('https://example.com');
      await page.getByLabel('用户名', { exact: true }).fill('alice@example.com');
      await page.getByLabel('密码', { exact: true }).fill('ui-password-secret');
      await page.getByLabel('提交按钮选择器（可选）', { exact: true }).fill('#login');
      await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).check();
      await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true }).fill('ABC1');
      await page.getByRole('button', { name: '加密保存', exact: true }).click();
      try {
        await page.getByText('请输入有效的 Base32 二步验证密钥或 otpauth:// 链接', { exact: true })
          .waitFor({ timeout: 3000 });
      } catch (error) {
        throw new Error(`无效密钥提示未出现：\n${await page.locator('body').innerText()}`, { cause: error });
      }

      await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true })
        .fill(`otpauth://totp/Amazon:alice?secret=${SECRET.toLowerCase()}&issuer=Amazon`);
      await page.getByLabel('验证码输入框选择器', { exact: true }).fill('#otp');
      await page.getByLabel('验证码位数', { exact: true }).selectOption('8');
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-totp-form.png'), fullPage: true });
      await page.getByRole('button', { name: '加密保存', exact: true }).click();
      await page.getByText('已配置二步验证 · 8 位', { exact: true }).waitFor();
      expect(await page.getByLabel('凭据名称', { exact: true }).inputValue()).toBe('');
      expect(await page.getByLabel('网站 Origin', { exact: true }).inputValue()).toBe('https://');
      expect(await page.getByLabel('用户名', { exact: true }).inputValue()).toBe('');
      expect(await page.getByLabel('密码', { exact: true }).inputValue()).toBe('');
      expect(await page.getByLabel('提交按钮选择器（可选）', { exact: true }).inputValue()).toBe('');
      expect(await page.getByLabel('同时配置 TOTP 二步验证', { exact: true }).isChecked()).toBe(false);
      expect(await page.getByLabel('TOTP 密钥或 otpauth:// 链接', { exact: true }).count()).toBe(0);
      expect(await page.locator('body').innerText()).not.toContain(SECRET);
      // 等 React 提交后的原生输入框画面合成完成，再检查最终视觉状态。
      await page.waitForTimeout(250);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-totp-saved.png'), fullPage: true });

      await page.getByRole('button', { name: '环境管理', exact: true }).click();
      await page.getByRole('button', { name: '账号', exact: true }).click();
      await page.getByText('已配置二步验证 · 8 位', { exact: true }).waitFor();
      await electronApp.close();
      electronApp = undefined;

      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const row = db.prepare('SELECT * FROM account_credentials').get() as Record<string, unknown>;
      db.close();
      expect(row).toMatchObject({ totp_selector: '#otp', totp_digits: 8, totp_period: 30 });
      expect(row.totp_ciphertext).toEqual(expect.any(String));
      expect(JSON.stringify(row)).not.toContain(SECRET);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
