import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!UI_SMOKE)('Electron 批量启动页 UI', () => {
  it('追加、非法 URL、替换和清空均可操作并回显，键盘取消与窄窗口布局正常', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-batch-startup-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
      join(process.cwd(), '.context', 'ui-profile-batch-startup');
    mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;

    const capture = async (name: string) => {
      await page.screenshot({ path: join(artifactDir, `${name}.png`) });
    };

    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_KEK: '55'.repeat(32) },
      });
      page = await electronApp.firstWindow();
      await page.getByRole('heading', { name: '环境管理' }).waitFor();
      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
      });

      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('startup-batch');
      await page.getByLabel('创建数量').fill('2');
      await page.getByLabel('启动页面', { exact: true }).fill('https://initial.example.com/home');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.getByText('startup-batch-01', { exact: true }).waitFor();
      await page.getByText('startup-batch-02', { exact: true }).waitFor();

      const openBatch = async () => {
        await page.getByLabel('全选环境').check();
        await page.getByRole('button', { name: '批量编辑 (2)', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '批量编辑环境' });
        await dialog.waitFor();
        return dialog;
      };

      const closeFeedback = async () => {
        const close = page.getByRole('button', { name: '关闭批量操作结果', exact: true });
        if (await close.isVisible()) await close.click();
      };

      const openEditor = async (profileName: string) => {
        const card = page.locator('.profile-card').filter({ hasText: profileName });
        await card.getByRole('button', { name: '编辑', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '编辑环境' });
        await dialog.waitFor();
        return dialog;
      };

      const closeEditor = async (dialog: ReturnType<Page['getByRole']>) => {
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
      };

      let dialog = await openBatch();
      expect(await dialog.getByLabel('批量修改分组', { exact: true })
        .evaluate((input) => input === document.activeElement)).toBe(true);
      await dialog.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      dialog = await openBatch();
      await dialog.getByLabel('批量修改启动页面').selectOption('append');
      const applyButton = dialog.getByRole('button', { name: '应用到 2 个环境', exact: true });
      expect(await applyButton.isDisabled()).toBe(true);
      await dialog.getByRole('alert').filter({ hasText: '请至少输入一个 URL' }).waitFor();
      await dialog.getByLabel('批量启动页面 URL').fill('https://added.example/docs');
      await dialog.getByLabel('批量修改启动页面').scrollIntoViewIfNeeded();
      await capture('01-append-dialog');
      await applyButton.click();
      await dialog.waitFor({ state: 'hidden' });
      const feedback = page.locator('.batch-feedback');
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await feedback.getByText('成功保存的启动页配置将在对应环境下次启动后生效。', { exact: true }).waitFor();
      await closeFeedback();

      let editor = await openEditor('startup-batch-01');
      expect(await editor.getByLabel('编辑启动页面').inputValue()).toBe([
        'https://initial.example.com/home',
        'https://added.example/docs',
      ].join('\n'));
      await editor.getByLabel('编辑启动页面').scrollIntoViewIfNeeded();
      await capture('02-appended-editor');
      await closeEditor(editor);

      dialog = await openBatch();
      await dialog.getByLabel('批量修改启动页面').selectOption('replace');
      await dialog.getByLabel('批量启动页面 URL').fill('file:///etc/passwd');
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await feedback.getByText('批量编辑：成功 0 个，失败 2 个', { exact: true }).waitFor();
      expect(await feedback.locator('li').count()).toBe(2);
      expect(await feedback.getByText('启动页面仅允许不含凭据的 HTTP(S) URL', { exact: true }).count()).toBe(2);
      await feedback.scrollIntoViewIfNeeded();
      await page.locator('.toast-stack').waitFor({ state: 'hidden', timeout: 8000 });
      await capture('03-invalid-url-feedback');
      await closeFeedback();

      editor = await openEditor('startup-batch-02');
      expect(await editor.getByLabel('编辑启动页面').inputValue()).toBe([
        'https://initial.example.com/home',
        'https://added.example/docs',
      ].join('\n'));
      await closeEditor(editor);

      dialog = await openBatch();
      await dialog.getByLabel('批量修改启动页面').selectOption('replace');
      await dialog.getByLabel('批量启动页面 URL').fill('https://replaced.example/start');
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await closeFeedback();

      dialog = await openBatch();
      await dialog.getByLabel('批量修改启动页面').selectOption('clear');
      await dialog.getByText('这会解除所选环境当前的一键站点关联').waitFor();
      await dialog.getByLabel('批量修改启动页面').scrollIntoViewIfNeeded();
      await capture('04-clear-confirmation');
      await dialog.getByRole('button', { name: '应用到 2 个环境', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await feedback.getByText('批量编辑：成功 2 个，失败 0 个', { exact: true }).waitFor();
      await closeFeedback();

      editor = await openEditor('startup-batch-01');
      expect(await editor.getByLabel('编辑启动页面').inputValue()).toBe('');
      await closeEditor(editor);

      const widths = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth + 1);

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare('SELECT startup_urls FROM profiles ORDER BY name').all() as Array<{
        startup_urls: string;
      }>;
      db.close();
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => JSON.parse(row.startup_urls).length === 0)).toBe(true);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
