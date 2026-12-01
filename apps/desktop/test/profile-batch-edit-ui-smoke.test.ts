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

describe.skipIf(!SMOKE)('Electron 批量整理环境 UI', () => {
  it('展示逐项失败，并完成批量分组、添加移除标签和移出分组', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-batch-edit-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    const initialTags = ['旧标签', ...Array.from({ length: 19 }, (_, index) => `标签${index + 1}`)];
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
      await page.getByLabel('新分组名称').fill('待整理');
      await page.getByRole('button', { name: '创建分组', exact: true }).click();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('batch-organize');
      await page.getByLabel('创建数量').fill('2');
      await page.getByLabel('环境标签', { exact: true }).fill(initialTags.join(', '));
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('batch-organize-01', { exact: true }).waitFor();
      await page.getByText('batch-organize-02', { exact: true }).waitFor();

      await page.getByLabel('全选环境').check();
      await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
      await page.getByLabel('批量添加标签').fill('新标签');
      await page.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      const failedFeedback = page.locator('.batch-feedback');
      await failedFeedback.getByText('批量编辑：成功 0 个，失败 2 个', { exact: true }).waitFor();
      expect(await failedFeedback.locator('li').count()).toBe(2);
      expect(await failedFeedback.getByText('每个环境最多设置 20 个标签', { exact: true }).count()).toBe(2);
      expect(await page.getByLabel(/还有 16 个标签：/).count()).toBe(2);
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '00-batch-edit-failures.png'), fullPage: true });
      await page.getByRole('button', { name: '关闭批量操作结果', exact: true }).click();

      await page.getByLabel('全选环境').check();
      await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
      await page.getByLabel('批量修改分组').selectOption({ label: '移动到：待整理' });
      await page.getByLabel('批量添加标签').fill('重点, 美区');
      await page.getByLabel('批量移除标签').fill(initialTags.join(', '));
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '01-batch-edit-dialog.png'), fullPage: true });
      await page.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      const successFeedback = page.locator('.batch-feedback');
      await successFeedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      expect(await page.locator('.profile-tag.user-tag').allTextContents()).toEqual(['重点', '美区', '重点', '美区']);
      expect(await page.locator('.profile-tag.user-tag').getByText('旧标签', { exact: true }).count()).toBe(0);
      for (const name of ['batch-organize-01', 'batch-organize-02']) {
        const card = page.locator('article.profile-card').filter({ hasText: name });
        await card.getByText('待整理', { exact: true }).waitFor();
      }
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '02-batch-edit-result.png'), fullPage: true });

      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
      });
      await expect.poll(() => page.locator('.profile-tag.user-tag').allTextContents())
        .toEqual(['重点', '美区', '重点', '美区']);
      await page.getByLabel('全选环境').check();
      if (artifactDir) await page.screenshot({ path: join(artifactDir, '03-batch-edit-compact.png'), fullPage: true });
      await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
      await page.getByLabel('批量修改分组').selectOption('clear');
      await page.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await page.locator('.batch-feedback').getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      for (const name of ['batch-organize-01', 'batch-organize-02']) {
        const card = page.locator('article.profile-card').filter({ hasText: name });
        await card.getByText('未分组', { exact: true }).waitFor();
      }

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare('SELECT group_id, tags FROM profiles ORDER BY name').all() as Array<{
        group_id: string | null;
        tags: string;
      }>;
      db.close();
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.group_id)).toEqual([null, null]);
      expect(rows.map((row) => JSON.parse(row.tags))).toEqual([['重点', '美区'], ['重点', '美区']]);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
