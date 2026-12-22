import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication } from 'patchright';

const UI_SMOKE = process.env.SHADOWEDGE_UI_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS ??
  join(process.cwd(), '.context', 'ui-proxy-delete');

describe.skipIf(!UI_SMOKE)('Electron 代理删除确认与解绑', () => {
  let electronApp: ElectronApplication | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await electronApp?.close().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('使用中删除可取消、确认解绑，失败后可重试，空列表反馈正常', async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-proxy-delete-ui-'));
    mkdirSync(artifactDir, { recursive: true });
    electronApp = await _electron.launch({
      executablePath: electronBinary,
      args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
      cwd: dir,
      env: { ...process.env, SHADOWEDGE_KEK: '69'.repeat(32) },
    });
    const page = await electronApp.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1440, 900);
    });
    await page.getByRole('heading', { name: '环境管理' }).waitFor();

    const createProxy = async (label: string) => {
      await page.getByRole('button', { name: '新建代理', exact: true }).click();
      const dialog = page.getByRole('dialog').filter({ hasText: '新建代理' });
      await dialog.getByLabel('代理名称', { exact: true }).fill(label);
      await dialog.getByLabel('代理主机', { exact: true }).fill('10.30.0.8');
      await dialog.getByLabel('代理端口', { exact: true }).fill('18080');
      await dialog.getByRole('button', { name: '创建代理', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByText(label, { exact: true }).waitFor();
    };
    const proxyCard = (label: string) => page.locator('.proxy-card').filter({ hasText: label });
    const deleteButton = (label: string) => proxyCard(label).getByRole('button', { name: '删除', exact: true });

    await page.getByRole('button', { name: '代理', exact: true }).click();
    await createProxy('delete-used');
    await createProxy('delete-retry');

    await page.getByRole('button', { name: '环境管理', exact: true }).click();
    await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
    const createDialog = page.getByRole('dialog').filter({ hasText: '新建环境' });
    await createDialog.getByPlaceholder('例如：美区亚马逊-01').fill('delete-binding-env');
    await createDialog.getByRole('button', { name: '创建环境', exact: true }).click();
    await createDialog.waitFor({ state: 'hidden' });
    const profileCard = page.locator('article.profile-card').filter({ hasText: 'delete-binding-env' });
    await profileCard.waitFor();
    await profileCard.getByRole('button', { name: '编辑', exact: true }).click();
    const editDialog = page.getByRole('dialog', { name: '编辑环境' });
    const primarySelect = editDialog.getByLabel('编辑环境代理', { exact: true });
    const option = primarySelect.locator('option').filter({ hasText: 'delete-used' }).first();
    const proxyId = await option.getAttribute('value');
    if (!proxyId) throw new Error('找不到待删除代理的 option value');
    await primarySelect.selectOption(proxyId);
    await editDialog.getByRole('button', { name: '保存修改', exact: true }).click();
    await editDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '代理', exact: true }).click();
    await expect.poll(() => proxyCard('delete-used').locator('.proxy-usage span').textContent())
      .toBe('用于 1 个环境：delete-binding-env');
    await deleteButton('delete-used').click();
    const confirmDialog = page.getByRole('dialog', { name: '删除正在使用的代理？' });
    await confirmDialog.getByText('环境：delete-binding-env。', { exact: false }).waitFor();
    await confirmDialog.getByText('可能直连真实网络', { exact: false }).waitFor();
    await page.screenshot({ path: join(artifactDir, '01-delete-used-confirm-1440.png') });

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1080, 760);
    });
    await page.waitForTimeout(250);
    const dialogLayout = await confirmDialog.evaluate((panel) => ({
      overflowX: panel.scrollWidth > panel.clientWidth + 1,
      outsideViewport: panel.getBoundingClientRect().left < 0 ||
        panel.getBoundingClientRect().right > window.innerWidth,
    }));
    expect(dialogLayout).toEqual({ overflowX: false, outsideViewport: false });
    await page.screenshot({ path: join(artifactDir, '02-delete-used-confirm-1080.png') });

    await page.keyboard.press('Escape');
    await confirmDialog.waitFor({ state: 'hidden' });
    expect(await deleteButton('delete-used')
      .evaluate((button) => button === document.activeElement)).toBe(true);
    await deleteButton('delete-used').click();
    await confirmDialog.getByRole('button', { name: '取消', exact: true }).click();
    await confirmDialog.waitFor({ state: 'hidden' });
    expect(await page.locator('.proxy-card').count()).toBe(2);

    await deleteButton('delete-used').click();
    await confirmDialog.getByRole('button', { name: '删除并解除引用', exact: true }).click();
    await confirmDialog.waitFor({ state: 'hidden' });
    await proxyCard('delete-used').waitFor({ state: 'hidden' });
    await page.getByText('已删除代理「delete-used」并解除 1 个环境的关联；请在下次启动前检查线路', { exact: true })
      .waitFor();

    await page.getByRole('button', { name: '环境管理', exact: true }).click();
    await profileCard.getByRole('button', { name: '编辑', exact: true }).click();
    const reopenedEditor = page.getByRole('dialog', { name: '编辑环境' });
    await expect.poll(() => reopenedEditor.getByLabel('编辑环境代理', { exact: true }).inputValue())
      .toBe('builtin:direct');
    await reopenedEditor.getByRole('button', { name: '取消', exact: true }).click();

    const retryProxy = await electronApp.evaluate(async ({ BrowserWindow }, label) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error('找不到主窗口');
      return window.webContents.executeJavaScript(`(async () => {
        const items = await window.shadowedge.api['proxy:list'](undefined);
        const target = items.find((item) => item.label === ${JSON.stringify(label)});
        if (!target) throw new Error('待重试代理不存在');
        await window.shadowedge.api['proxy:delete'](target.id);
        return target;
      })()`);
    }, 'delete-retry');
    await page.getByRole('button', { name: '代理', exact: true }).click();
    await deleteButton('delete-retry').click();
    const retryDialog = page.getByRole('dialog', { name: '删除代理？' });
    await retryDialog.getByRole('button', { name: '删除代理', exact: true }).click();
    await retryDialog.getByRole('alert').filter({ hasText: '不存在' }).waitFor();
    expect(await retryDialog.getByRole('button', { name: '删除代理', exact: true }).isEnabled()).toBe(true);
    await page.screenshot({ path: join(artifactDir, '03-delete-failed-retry.png') });

    await electronApp.evaluate(async ({ BrowserWindow }, target) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error('找不到主窗口');
      await window.webContents.executeJavaScript(
        `window.shadowedge.api['proxy:upsert'](${JSON.stringify({ ...target, password: 'retry-secret' })})`,
      );
    }, retryProxy);
    await electronApp.evaluate(() => {
      setTimeout(() => {
        const until = Date.now() + 1200;
        while (Date.now() < until) { /* 让删除 IPC 暂时停留在主进程队列，以覆盖提交中状态。 */ }
      }, 200);
    });
    await retryDialog.getByRole('button', { name: '删除代理', exact: true }).click();
    const busyButton = retryDialog.getByRole('button', { name: '处理中…', exact: true });
    await busyButton.waitFor({ state: 'visible' });
    expect(await busyButton.isDisabled()).toBe(true);
    expect(await retryDialog.getByRole('button', { name: '取消', exact: true }).isDisabled()).toBe(true);
    await retryDialog.waitFor({ state: 'hidden' });
    await proxyCard('delete-retry').waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: '暂无代理线路', exact: true }).waitFor();
    await page.locator('.toast').evaluateAll((toasts) => {
      for (const toast of toasts) {
        if (toast instanceof HTMLButtonElement) toast.click();
      }
    });
    await page.screenshot({ path: join(artifactDir, '04-deleted-empty.png') });
    expect(await pageErrors).toEqual([]);
  }, 150000);
});
