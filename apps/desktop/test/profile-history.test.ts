import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  captureProfileHistory,
  isValidProfileHistorySnapshot,
  restoreProfileHistory,
} from '../src/main/services/profile-history.js';

describe('Chromium 历史快照', () => {
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'shadowedge-profile-history-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('关闭后捕获 SQLite，启动前原子恢复且 URL 可查', async () => {
    const source = join(dir, 'source');
    const defaultDir = join(source, 'Default');
    const databasePath = join(defaultDir, 'History');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(defaultDir, { recursive: true });
    const database = new DatabaseSync(databasePath);
    database.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT NOT NULL)');
    database.prepare('INSERT INTO urls (id, url) VALUES (1, ?)').run('https://seller.example.test/home');
    database.close();

    const snapshot = await captureProfileHistory(source);
    expect(snapshot).toBeDefined();
    expect(isValidProfileHistorySnapshot(snapshot)).toBe(true);

    const restored = join(dir, 'restored');
    await restoreProfileHistory(restored, snapshot);
    const restoredDatabase = new DatabaseSync(join(restored, 'Default', 'History'), { readOnly: true });
    expect(restoredDatabase.prepare('SELECT url FROM urls').all()).toEqual([
      { url: 'https://seller.example.test/home' },
    ]);
    restoredDatabase.close();
    expect(readFileSync(databasePath)).toEqual(readFileSync(join(restored, 'Default', 'History')));
  });

  it('拒绝非 SQLite 与畸形 base64，不覆盖已有目录', async () => {
    expect(isValidProfileHistorySnapshot({ database: 'not-base64' })).toBe(false);
    expect(isValidProfileHistorySnapshot({ database: Buffer.from('plain text').toString('base64') })).toBe(false);

    const target = join(dir, 'existing');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'keep'), 'newer-crash-state');
    const valid = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(32)]).toString('base64');
    await expect(restoreProfileHistory(target, { database: valid })).rejects.toMatchObject({
      code: 'E_STORAGE_STATE_FAILED',
    });
    expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('newer-crash-state');
  });
});
