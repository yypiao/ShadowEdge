import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';
import { expect as expectBrowser } from 'patchright/test';

const SMOKE = process.env.SHADOWEDGE_SMOKE === '1';
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!SMOKE)('Electron BitBrowser 风格单环境交互与编辑器 UI 验收', () => {
  it('创建/编辑窗口（账号+2FA+多开+URL标签+Cookie）与行内更多菜单全闭环', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-bitbrowser-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;

    const capture = async (name: string) => {
      if (artifactDir) {
        await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: false });
      }
    };

    try {
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`],
        cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KEK: '55'.repeat(32),
        },
      });
      page = await electronApp.firstWindow();
      await page.setViewportSize({ width: 1360, height: 860 });

      // 1. 打开新建窗口弹窗，默认选中「托管设备（官方推荐）」，展示免配置卖点与登录引导
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      const createDialog = page.getByRole('dialog', { name: '新建环境' });
      await createDialog.waitFor();
      await expectBrowser(createDialog.getByRole('radio', { name: /购买 \/ 分配托管设备/ })).toHaveAttribute('aria-checked', 'true');
      await expectBrowser(createDialog.getByText('官方托管设备 · 零配置即开即用')).toBeVisible();
      await capture('00-create-managed-default');

      // 切换到「自定义环境（自带代理）」并验证免费 0/20 额度 + 一键生成新指纹
      await createDialog.getByRole('radio', { name: /自定义环境/ }).click();
      await expectBrowser(createDialog.getByText('免费自定义额度：0 / 20')).toBeVisible();

      await createDialog.getByLabel('环境名称', { exact: true }).fill('日区主力店');
      await createDialog.getByLabel('环境标签', { exact: true }).fill('重点, 日区');
      await createDialog.getByLabel('平台登录用户名', { exact: true }).fill('david159559@gmail.com');
      await createDialog.getByLabel('平台登录密码', { exact: true }).fill('StrongPass!2026');
      await createDialog.getByLabel('2FA 秘钥', { exact: true }).fill('JBSWY3DPEHPK3PXP');
      await createDialog.getByRole('radiogroup', { name: '多开设置' }).getByText('不允许').click();
      await createDialog.getByLabel('环境备注', { exact: true }).fill('david159559@gmail.com');

      await createDialog.getByLabel('打开指定网址输入').fill('https://cleanip.io/\nhttps://example.com/shop');
      await createDialog.getByRole('button', { name: '添加网址' }).click();
      await expectBrowser(createDialog.locator('.bit-url-chip')).toHaveCount(2);

      await capture('01-create-dialog-basic');

      // 切换到指纹设置，点击「一键生成新指纹」
      await createDialog.getByRole('button', { name: '指纹设置', exact: true }).click();
      await createDialog.getByRole('button', { name: '一键生成新指纹' }).click();
      await page.getByText('已一键生成全新一致指纹').waitFor();

      // 切换到 Cookie 分区并填写 Cookie JSON
      await createDialog.getByRole('button', { name: 'Cookie', exact: true }).click();
      await createDialog.getByLabel('窗口 Cookie JSON').fill(JSON.stringify([
        { name: 'JSESSIONID', value: 'DEMO123456', domain: '.example.com', path: '/', httpOnly: true, secure: true },
      ], null, 2));
      await capture('02-create-dialog-cookie');

      await createDialog.getByRole('button', { name: '创建环境', exact: true }).click();
      await createDialog.waitFor({ state: 'hidden' });
      await expectBrowser(page.getByText('托管 0 · 自定义 1/20')).toBeVisible();

      // 2. 切到列表视图，打开右侧 ⋮ 更多操作菜单
      await page.getByRole('group', { name: '环境列表显示方式' }).getByRole('button', { name: '列表' }).click();
      await page.locator('tr', { hasText: '日区主力店' }).waitFor();

      await page.getByRole('button', { name: '更多操作 日区主力店', exact: true }).click();
      const menu = page.getByRole('menu', { name: '环境 日区主力店 更多操作' });
      await menu.waitFor();
      await expectBrowser(menu.getByRole('menuitem', { name: '修改窗口配置' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '克隆窗口' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '导出窗口' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '导出Cookie' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '分享窗口与他人共用' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '转移窗口给他人' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '清空窗口缓存' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '清除窗口Cookie' })).toBeVisible();
      await expectBrowser(menu.getByRole('menuitem', { name: '删除窗口' })).toBeVisible();
      await capture('03-table-action-menu');

      // 展开「清空窗口缓存」子菜单并执行
      await menu.getByRole('menuitem', { name: '清空窗口缓存' }).hover();
      const cacheSub = page.getByRole('menu', { name: '清空窗口缓存选项' });
      await cacheSub.waitFor();
      await capture('04-cache-submenu');
      page.once('dialog', (dialog) => dialog.accept());
      await cacheSub.getByRole('menuitem', { name: '清空全部缓存（保留Cookie）' }).click();
      await page.getByText('已清空「日区主力店」的全部缓存', { exact: false }).waitFor();

      // 3. 克隆窗口
      await page.getByRole('button', { name: '更多操作 日区主力店', exact: true }).click();
      await page.getByRole('menuitem', { name: '克隆窗口' }).click();
      const cloneDialog = page.getByRole('dialog', { name: '克隆窗口' });
      await cloneDialog.waitFor();
      await cloneDialog.getByRole('button', { name: '确认克隆' }).click();
      await cloneDialog.waitFor({ state: 'hidden' });
      await page.locator('tr', { hasText: '日区主力店-副本' }).waitFor();

      // 4. 修改窗口配置（验证 序号、复制ID、已保存的用户名/多开设置/URL chips/Cookie 回显）
      await page.getByRole('button', { name: '更多操作 日区主力店', exact: true }).click();
      await page.getByRole('menuitem', { name: '修改窗口配置' }).click();
      const editDialog = page.getByRole('dialog', { name: '编辑窗口' });
      await editDialog.waitFor();
      await expectBrowser(editDialog.getByRole('button', { name: '复制ID' })).toBeVisible();
      await expectBrowser(editDialog.getByLabel('平台登录用户名')).toHaveValue('david159559@gmail.com');
      await expectBrowser(editDialog.locator('.bit-url-chip')).toHaveCount(2);
      await capture('05-edit-dialog-basic');

      await editDialog.getByRole('button', { name: 'Cookie', exact: true }).click();
      await expect.poll(() => editDialog.getByLabel('窗口 Cookie JSON').inputValue()).toContain('JSESSIONID');
      await capture('06-edit-dialog-cookie');
      await editDialog.getByRole('button', { name: '取消' }).click();
      await editDialog.waitFor({ state: 'hidden' });

      // 5. 清除窗口 Cookie
      await page.getByRole('button', { name: '更多操作 日区主力店', exact: true }).click();
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('menuitem', { name: '清除窗口Cookie' }).click();
      await page.getByText('已清除「日区主力店」的 1 条 Cookie', { exact: false }).waitFor();

      // 6. 删除窗口子菜单 -> 移入回收站
      await page.getByRole('button', { name: '更多操作 日区主力店-副本' }).click();
      await page.getByRole('menuitem', { name: '删除窗口' }).hover();
      const deleteSub = page.getByRole('menu', { name: '删除窗口选项' });
      await deleteSub.waitFor();
      page.once('dialog', (dialog) => dialog.accept());
      await deleteSub.getByRole('menuitem', { name: '移入回收站（可恢复）' }).click();
      await page.locator('tr', { hasText: '日区主力店-副本' }).waitFor({ state: 'hidden' });
    } finally {
      if (electronApp) await electronApp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
