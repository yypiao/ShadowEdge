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

describe.skipIf(!SMOKE)('Electron + Chromium 登录态版本 UI', () => {
  it('空状态、运行中检查点、停止自动留版和恢复前保护完整可见', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-state-versions-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!, SHADOWEDGE_KEK: '44'.repeat(32) },
      });
      const page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('state-version-ui');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('state-version-ui', { exact: true }).waitFor();

      await page.getByRole('button', { name: '登录态版本 state-version-ui', exact: true }).click();
      await page.getByText('还没有历史版本', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: '保存当前版本', exact: true }).isDisabled()).toBe(true);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-state-versions-empty.png'), fullPage: true });
      await page.getByRole('button', { name: '关闭', exact: true }).click();

      await page.getByRole('button', { name: '启动', exact: true }).click();
      await page.getByRole('button', { name: '停止', exact: true }).waitFor({ timeout: 60000 });
      await page.locator('article.profile-card').getByText('● 运行中', { exact: true }).waitFor({ timeout: 60000 });
      await page.getByRole('button', { name: '登录态版本 state-version-ui', exact: true }).click();
      await page.getByRole('button', { name: '保存运行中的当前版本', exact: true }).click();
      await page.getByText('手动保存', { exact: true }).waitFor();
      expect(await page.locator('.state-version-item').count()).toBe(1);
      expect(await page.locator('.state-version-item').first().getByRole('button', { name: '恢复', exact: true }).isDisabled()).toBe(true);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-state-version-running.png'), fullPage: true });
      await page.getByRole('button', { name: '关闭', exact: true }).click();

      await page.getByRole('button', { name: '停止', exact: true }).click();
      await page.getByRole('button', { name: '启动', exact: true }).waitFor({ timeout: 60000 });
      await page.getByRole('button', { name: '登录态版本 state-version-ui', exact: true }).click();
      await page.getByText('正常停止', { exact: true }).waitFor();
      expect(await page.locator('.state-version-item').count()).toBe(2);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-state-version-after-close.png'), fullPage: true });

      await page.locator('.state-version-item').first().getByRole('button', { name: '恢复', exact: true }).click();
      await page.getByText('当前登录态会先自动保存为“恢复前保护”', { exact: false }).waitFor();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '03-state-version-restore-confirm.png'), fullPage: true });
      await page.getByRole('button', { name: '确认恢复', exact: true }).click();
      await page.getByText('恢复前保护', { exact: true }).first().waitFor();
      expect(await page.locator('.state-version-item').count()).toBe(3);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '04-state-version-restored.png'), fullPage: true });
      await page.getByRole('button', { name: '关闭', exact: true }).click();

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const reasons = db.prepare('SELECT reason FROM profile_storage_state_versions ORDER BY created_at, rowid').all() as Array<{ reason: string }>;
      const currentCount = db.prepare('SELECT COUNT(*) AS count FROM profile_storage_states').get() as { count: number };
      db.close();
      expect(reasons.map((row) => row.reason)).toEqual(['manual', 'close', 'before-restore']);
      expect(currentCount.count).toBe(1);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);
});
