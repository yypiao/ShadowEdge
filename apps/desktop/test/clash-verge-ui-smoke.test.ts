import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { _electron, type ElectronApplication } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const electronBinary = createRequire(import.meta.url)('electron') as string;
const appRoot = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!SMOKE)('Electron Clash Verge 节点选择 UI', () => {
  it('主代理及前置可从节点列表添加，代理管理不显示虚拟端口或普通编辑入口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-clash-ui-'));
    let electronApp: ElectronApplication | undefined;
    try {
      const configPath = join(dir, 'clash-verge.yaml');
      writeFileSync(configPath, [
        'proxies:',
        '  - name: 美国 UI 节点',
        '    type: ss',
        '    server: node.invalid',
        '    port: 443',
        '    cipher: aes-128-gcm',
        '    password: ui-secret-must-not-persist',
        '  - name: 日本 UI 前置',
        '    type: ss',
        '    server: upstream.invalid',
        '    port: 443',
        '    cipher: aes-128-gcm',
        '    password: ui-upstream-secret-must-not-persist',
      ].join('\n'), { mode: 0o600 });
      electronApp = await _electron.launch({
        executablePath: electronBinary,
        args: [appRoot, `--user-data-dir=${join(dir, 'electron-data')}`], cwd: dir,
        env: {
          ...process.env,
          SHADOWEDGE_KERNEL_EXECUTABLE: executablePath!,
          SHADOWEDGE_KEK: '59'.repeat(32),
          SHADOWEDGE_CLASH_VERGE_CONFIG: configPath,
          SHADOWEDGE_MIHOMO_BINARY: join(dir, 'not-used'),
        },
      });
      const page = await electronApp.firstWindow();
      await page.getByRole('button', { name: '+ 新建 / 批量创建' }).click();
      await page.getByLabel('主代理', { exact: true }).selectOption({ label: '美国 UI 节点 · ss' });
      await expect.poll(() => page.getByLabel('主代理', { exact: true }).inputValue()).toContain('clash-verge-');
      await page.getByLabel('主代理前置', { exact: true }).selectOption({ label: '日本 UI 前置 · ss' });
      await expect.poll(() => page.getByLabel('主代理前置', { exact: true }).inputValue()).toContain('clash-verge-');
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('button', { name: '代理', exact: true }).click();
      const card = page.locator('div').filter({ hasText: 'Clash · 美国 UI 节点' })
        .filter({ has: page.getByRole('button', { name: '健康检查', exact: true }) }).last();
      await card.getByText('ss', { exact: true }).waitFor();
      await card.getByText('Clash Verge · 独立线路', { exact: true }).waitFor();
      expect(await card.innerText()).not.toContain('127.0.0.1:0');
      expect(await card.getByRole('button', { name: '编辑', exact: true }).count()).toBe(0);
      expect(await card.getByRole('button', { name: '复制', exact: true }).count()).toBe(0);
      expect(await card.getByRole('button', { name: '删除', exact: true }).count()).toBe(1);

      await electronApp.close();
      electronApp = undefined;
      const db = new DatabaseSync(join(dir, 'electron-data', 'shadowedge.db'), { readOnly: true });
      const saved = db.prepare("SELECT provider, external_ref, host, port, secret_ciphertext FROM proxies WHERE external_ref = '美国 UI 节点'").get();
      expect(saved).toMatchObject({
        provider: 'clash-verge', external_ref: '美国 UI 节点', host: '127.0.0.1', port: 0,
        secret_ciphertext: null,
      });
      const allReferences = db.prepare('SELECT provider, external_ref, host, port, secret_ciphertext FROM proxies').all();
      expect(allReferences).toHaveLength(2);
      expect(JSON.stringify(allReferences)).not.toContain('ui-secret-must-not-persist');
      expect(JSON.stringify(allReferences)).not.toContain('ui-upstream-secret-must-not-persist');
      db.close();
    } finally {
      await electronApp?.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
