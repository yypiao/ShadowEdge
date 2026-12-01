import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication } from 'patchright';

const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(process.env.SHADOWEDGE_SMOKE !== '1')('Electron 弹窗后台刷新', () => {
  it('同步刷新和弹窗滚动不会关闭新建环境或清空输入', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-dialog-refresh-'));
    let electronApp: ElectronApplication | undefined;
    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: { ...process.env, SHADOWEDGE_INSECURE_SECRET_STORE: '1' },
      });
      const page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      const dialog = page.getByRole('dialog', { name: '新建环境' });
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('滚动后保持打开');
      await dialog.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await expect.poll(() => dialog.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

      await electronApp.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (!window) throw new Error('主窗口不存在');
        window.webContents.send('configurationBinding:changed', {});
      });
      // 等待事件驱动的三次 IPC 查询完成，确保覆盖旧的整页卸载行为。
      await page.waitForTimeout(300);

      await dialog.waitFor({ state: 'visible' });
      expect(await page.getByPlaceholder('例如：美区亚马逊-01').inputValue()).toBe('滚动后保持打开');
      expect(await dialog.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect(await page.locator('.loading-card').count()).toBe(0);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
