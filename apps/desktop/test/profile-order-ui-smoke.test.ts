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

async function createProfile(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
  await page.getByPlaceholder('例如：美区亚马逊-01').fill(name);
  await page.getByRole('button', { name: '创建环境', exact: true }).click();
  await page.locator('.profile-name').filter({ hasText: name }).waitFor();
}

async function profileNames(page: Page): Promise<string[]> {
  return page.locator('.profile-name').allTextContents();
}

describe.skipIf(!SMOKE)('Electron 环境顺序 UI', () => {
  it('拖动与键盘排序可持久保存，过期列表拒绝后自动恢复并可重试', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-order-ui-'));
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
      await createProfile(page, 'order-a');
      await createProfile(page, 'order-b');
      await createProfile(page, 'other-c');
      await expect.poll(() => profileNames(page)).toEqual(['order-a', 'order-b', 'other-c']);
      await capture('00-initial-order');

      const source = page.getByRole('button', { name: '调整顺序 order-a', exact: true });
      const target = page.locator('.profile-card').filter({
        has: page.getByRole('heading', { name: 'other-c', exact: true }),
      });
      const targetBounds = await target.boundingBox();
      if (!targetBounds) throw new Error('目标环境卡片不可见');
      await source.dragTo(target, {
        targetPosition: { x: targetBounds.width - 12, y: 22 },
      });
      await expect.poll(() => profileNames(page)).toEqual(['order-b', 'other-c', 'order-a']);
      await page.getByText('环境顺序已保存', { exact: true }).waitFor();
      await capture('01-after-drag');

      const secondCard = page.locator('.profile-card').filter({
        has: page.getByRole('heading', { name: 'order-b', exact: true }),
      });
      await secondCard.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('编辑环境名称').fill('order-b-renamed');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await page.locator('.profile-name').filter({ hasText: 'order-b-renamed' }).waitFor();
      await expect.poll(() => profileNames(page)).toEqual(['order-b-renamed', 'other-c', 'order-a']);

      await page.getByRole('button', { name: '调整顺序 other-c', exact: true }).press('ArrowRight');
      await expect.poll(() => profileNames(page)).toEqual(['order-b-renamed', 'order-a', 'other-c']);
      await capture('02-after-keyboard-order');

      await page.reload();
      await page.locator('.profile-name').first().waitFor();
      await expect.poll(() => profileNames(page)).toEqual(['order-b-renamed', 'order-a', 'other-c']);
      await capture('03-after-reload');

      await page.getByLabel('搜索环境').fill('order-');
      await expect.poll(() => profileNames(page)).toEqual(['order-b-renamed', 'order-a']);
      await page.getByRole('button', { name: '调整顺序 order-a', exact: true }).press('ArrowLeft');
      await expect.poll(() => profileNames(page)).toEqual(['order-a', 'order-b-renamed']);
      await page.getByLabel('搜索环境').fill('');
      await expect.poll(() => profileNames(page)).toEqual(['order-a', 'order-b-renamed', 'other-c']);

      await page.getByLabel('搜索环境').fill('other-c');
      await expect.poll(() => page.getByRole('button', { name: '调整顺序 other-c', exact: true }).isDisabled()).toBe(true);
      await page.getByLabel('搜索环境').fill('no-such-profile');
      await page.getByText('没有符合当前搜索或分组条件的环境。').waitFor();
      await page.getByLabel('搜索环境').fill('');
      await expect.poll(() => profileNames(page)).toEqual(['order-a', 'order-b-renamed', 'other-c']);
      await capture('04-final-order');

      insertConcurrentProfile(dir);
      await page.getByRole('button', { name: '调整顺序 order-a', exact: true }).press('ArrowRight');
      await page.getByText('排序列表已变化，请刷新后重试', { exact: true }).waitFor();
      await expect
        .poll(() => profileNames(page))
        .toEqual(['order-a', 'order-b-renamed', 'other-c', 'concurrent-d']);
      await capture('05-stale-order-rejected');

      await page.getByRole('button', { name: '调整顺序 order-a', exact: true }).press('ArrowRight');
      await expect
        .poll(() => profileNames(page))
        .toEqual(['order-b-renamed', 'order-a', 'other-c', 'concurrent-d']);
      await page.getByText('环境顺序已保存', { exact: true }).last().waitFor();
      await capture('06-order-retry-succeeded');

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const rows = db.prepare('SELECT name FROM profiles ORDER BY display_order').all() as Array<{ name: string }>;
      const migrations = db.prepare('SELECT name FROM schema_migrations WHERE id = 27').all() as Array<{ name: string }>;
      db.close();
      expect(rows.map((row) => row.name)).toEqual([
        'order-b-renamed',
        'order-a',
        'other-c',
        'concurrent-d',
      ]);
      expect(migrations).toEqual([{ name: 'profile_display_order' }]);
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

function insertConcurrentProfile(dir: string): void {
  const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'));
  try {
    const columns = db.prepare('PRAGMA table_info(profiles)').all() as Array<{ name: string }>;
    const names = columns.map((column) => `"${column.name.replaceAll('"', '""')}"`);
    const values = columns.map((column) => {
      if (column.name === 'id') return '?';
      if (column.name === 'name') return '?';
      if (column.name === 'display_order') {
        return '(SELECT COALESCE(MAX(display_order), 0) + 1 FROM profiles)';
      }
      return `"${column.name.replaceAll('"', '""')}"`;
    });
    const result = db.prepare(
      `INSERT INTO profiles (${names.join(',')}) SELECT ${values.join(',')} FROM profiles WHERE name = ?`,
    ).run('concurrent-d', 'concurrent-d', 'other-c');
    if (result.changes !== 1) throw new Error('并发测试环境插入失败');
  } finally {
    db.close();
  }
}
