import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication, type Page } from 'patchright';
import { expect as expectBrowser } from 'patchright/test';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!SMOKE)('Electron 环境管理 UI', () => {
  it('标签、筛选、编辑、回收站恢复与永久删除形成完整闭环', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-management-ui-'));
    const artifactDir = process.env.SHADOWEDGE_UI_ARTIFACTS;
    if (artifactDir) mkdirSync(artifactDir, { recursive: true });
    let electronApp: ElectronApplication | undefined;
    let page: Page;
    const capture = async (name: string) => {
      if (artifactDir) await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: true });
    };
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
      await page.getByLabel('新分组名称').fill('美区店铺');
      await page.getByRole('button', { name: '创建分组', exact: true }).click();
      await page.getByLabel('按分组筛选').locator('option', { hasText: '美区店铺' }).waitFor({ state: 'attached' });

      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByPlaceholder('例如：美区亚马逊-01').fill('management-ui');
      await page.getByLabel('业务平台', { exact: true }).selectOption({ label: 'Amazon' });
      await page.getByText('策略目录：2026-11-06.1', { exact: true }).waitFor();
      await page.getByLabel('平台站点', { exact: true }).locator('option[value="amazon-ca"]').waitFor({ state: 'attached' });
      await page.getByLabel('平台站点', { exact: true }).selectOption('amazon-us');
      await page.getByLabel('环境分组', { exact: true }).selectOption({ label: '美区店铺' });
      await page.getByLabel('环境标签', { exact: true }).fill('重点, 美区, amazon, AMAZON');
      await page.getByLabel('启动页面', { exact: true }).fill('http://127.0.0.1:8765/start');
      await page.getByLabel('环境备注', { exact: true }).fill('UI 管理测试');
      await page.getByRole('dialog', { name: '新建环境' }).evaluate((dialog) => { dialog.scrollTop = 0; });
      await capture('00-create-dialog');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      await page.locator('article').filter({ hasText: 'management-ui' }).waitFor();
      expect(await page.locator('.profile-tag.user-tag').allTextContents()).toEqual(['重点', '美区']);
      await capture('01-profile-list');
      await page.getByLabel('切换站点 management-ui', { exact: true }).selectOption('amazon-de');
      await expect.poll(() => page.getByLabel('切换站点 management-ui', { exact: true }).inputValue())
        .toBe('amazon-de');
      await page.getByText('站点配置已保存，下次启动生效', { exact: true }).waitFor();

      const managementCard = page.locator('article').filter({ hasText: 'management-ui' });
      await expectBrowser(managementCard.getByText('固定内核：开发路径', { exact: false })).toBeHidden();
      await managementCard.locator('summary').filter({ hasText: '内核与运行详情' }).click();
      await page.getByText('固定内核：开发路径', { exact: false }).waitFor();
      await page.getByRole('button', { name: '内核升级', exact: true }).click();
      await page.getByText('内核升级灰度 · management-ui', { exact: true }).waitFor();
      await page.getByRole('button', { name: '关闭', exact: true }).click();

      await page.getByRole('button', { name: '调整指纹 management-ui', exact: true }).click();
      const timezoneInput = page.getByLabel('指纹时区', { exact: true });
      await timezoneInput.waitFor();
      await expect.poll(() => timezoneInput.evaluate((element) => element === document.activeElement)).toBe(true);
      await timezoneInput.fill('Europe/Berlin');
      await page.getByLabel('浏览器语言', { exact: true }).fill('de-DE, de, en-US');
      await page.getByLabel('指纹纬度', { exact: true }).fill('52.52');
      await page.getByLabel('指纹经度', { exact: true }).fill('13.405');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.locator('article').filter({ hasText: 'Europe/Berlin' }).waitFor();

      await page.getByRole('button', { name: '查看指纹 management-ui', exact: true }).click();
      const fingerprintDialog = page.getByRole('dialog', { name: 'management-ui 的指纹详情' });
      await fingerprintDialog.waitFor();
      const seedRow = fingerprintDialog.locator('.fingerprint-detail-row', { hasText: '指纹种子' }).locator('dd');
      const seedBefore = await seedRow.innerText();
      await expectBrowser(fingerprintDialog.getByText('Europe/Berlin · de-DE, de, en-US', { exact: false })).toBeVisible();
      await expectBrowser(fingerprintDialog.getByText('52.52000, 13.40500 ±50m', { exact: false })).toBeVisible();
      await capture('04-fingerprint-dialog-before-rotate');
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '随机更换指纹', exact: true }).click();
      await expect.poll(() => seedRow.innerText()).not.toBe(seedBefore);
      await expectBrowser(fingerprintDialog.getByText('Europe/Berlin · de-DE, de, en-US', { exact: false })).toBeVisible();
      await expectBrowser(fingerprintDialog.getByText('52.52000, 13.40500 ±50m', { exact: false })).toBeVisible();
      await page.getByText('指纹已随机更换，下次启动生效', { exact: false }).waitFor();
      await capture('05-fingerprint-dialog-after-rotate');
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await fingerprintDialog.waitFor({ state: 'hidden' });

      await page.getByRole('group', { name: '环境列表显示方式' }).getByRole('button', { name: '列表' }).click();
      await page.getByRole('button', { name: '查看指纹 management-ui', exact: true }).click();
      await page.getByRole('dialog', { name: 'management-ui 的指纹详情' }).waitFor();
      await capture('06-fingerprint-dialog-table-layout');
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.getByRole('group', { name: '环境列表显示方式' }).getByRole('button', { name: '卡片' }).click();

      await page.getByLabel('搜索环境').fill('no-such-profile');
      await page.getByText('没有符合当前搜索、平台、分组、标签、星标或最近打开条件的环境。').waitFor();
      expect(await page.locator('article').count()).toBe(0);
      await page.getByLabel('搜索环境').fill('management');
      expect(await page.locator('article').count()).toBe(1);
      await page.getByLabel('搜索环境').fill('amazon');
      expect(await page.locator('article').count()).toBe(1);
      await page.getByLabel('搜索环境').fill('');
      await page.getByLabel('按标签筛选').selectOption({ label: '重点' });
      expect(await page.locator('article').count()).toBe(1);
      await page.getByLabel('按标签筛选').selectOption('');
      await page.getByLabel('按分组筛选').selectOption({ label: '美区店铺' });
      expect(await page.locator('article').count()).toBe(1);

      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('编辑环境名称').fill('management-renamed');
      await page.getByLabel('编辑环境标签').fill('重点, 已验证');
      await page.getByLabel('编辑启动页面').fill('https://example.com/dashboard\nhttp://127.0.0.1:8765/start');
      await page.getByLabel('编辑环境备注').fill('已编辑');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.locator('article').filter({ hasText: 'management-renamed' }).waitFor();
      expect(await page.locator('.profile-tag.user-tag').allTextContents()).toEqual(['重点', '已验证']);

      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '移入回收站', exact: true }).click();
      await page.getByText('暂无环境。点击「新建 / 批量创建」创建第一个隔离环境。').waitFor();

      await page.getByRole('button', { name: '回收站 (1)', exact: true }).click();
      await page.locator('.recycle-item').filter({ hasText: 'management-renamed' }).waitFor();
      await capture('02-recycle-bin');
      await page.getByLabel('搜索环境').fill('no-such-profile');
      await page.getByText('没有符合条件的回收站环境', { exact: true }).waitFor();
      await page.getByLabel('搜索环境').fill('');
      await page.getByRole('button', { name: '恢复环境', exact: true }).click();
      await page.getByText('回收站为空', { exact: true }).waitFor();
      await page.getByRole('button', { name: '正常环境', exact: true }).click();
      await page.locator('article').filter({ hasText: 'management-renamed' }).waitFor();
      await page.getByRole('button', { name: '回收站 (0)', exact: true }).click();
      await page.getByText('回收站为空', { exact: true }).waitFor();
      await page.getByRole('button', { name: '正常环境', exact: true }).click();

      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '移入回收站', exact: true }).click();
      await page.getByRole('button', { name: '回收站 (1)', exact: true }).click();
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '永久删除', exact: true }).click();
      await page.getByText('回收站为空', { exact: true }).waitFor();
      await capture('03-empty-recycle-bin');
      expect(readdirSync(join(dir, 'electron-data', 'profiles'))).toEqual([]);

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const profileCount = db.prepare('SELECT COUNT(*) AS count FROM profiles').get() as { count: number };
      const groupCount = db.prepare('SELECT COUNT(*) AS count FROM profile_groups').get() as { count: number };
      db.close();
      expect(profileCount.count).toBe(0);
      expect(groupCount.count).toBe(1);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
