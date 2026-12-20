import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserHistorySnapshot } from '@shadowedge/core';
import { readDownloadHistory } from '../src/main/services/download-history.js';

const CHROME_EPOCH_OFFSET_US = 11_644_473_600_000_000n;

describe('Chromium 下载历史', () => {
  let dir: string;
  let userDataDir: string;
  let databasePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-download-history-test-'));
    userDataDir = join(dir, 'profile');
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    databasePath = join(userDataDir, 'Default', 'History');
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE downloads (
        id INTEGER PRIMARY KEY,
        current_path TEXT NOT NULL,
        target_path TEXT NOT NULL,
        start_time INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        state INTEGER NOT NULL
      )
    `);
    database.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function insertDownload(input: {
    id: number;
    fileName: string;
    currentPath?: string;
    targetPath?: string;
    state?: number;
    received?: number;
    total?: number;
    startedAt?: string;
  }): void {
    const database = new DatabaseSync(databasePath);
    const startedMs = Date.parse(input.startedAt ?? '2026-12-20T10:30:00.000Z');
    const startTime = BigInt(startedMs) * 1000n + CHROME_EPOCH_OFFSET_US;
    database.prepare(`
      INSERT INTO downloads
        (id, current_path, target_path, start_time, received_bytes, total_bytes, state)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.currentPath ?? input.targetPath ?? join(dir, input.fileName),
      input.targetPath ?? join(dir, input.fileName),
      startTime,
      input.received ?? 12,
      input.total ?? 12,
      input.state ?? 1,
    );
    database.close();
  }

  it('映射状态、时间和大小，并且只向调用方暴露文件是否存在', async () => {
    const existingPath = join(dir, 'report.txt');
    writeFileSync(existingPath, 'report');
    insertDownload({ id: 7, fileName: 'report.txt', targetPath: existingPath });
    insertDownload({
      id: 8,
      fileName: 'missing.zip',
      targetPath: join(dir, 'missing.zip'),
      state: 3,
      received: 20,
      total: 100,
      startedAt: '2026-12-20T11:00:00.000Z',
    });

    const downloads = await readDownloadHistory({ userDataDir });
    expect(downloads).toHaveLength(2);
    expect(downloads[0]!.item).toMatchObject({
      id: '8',
      fileName: 'missing.zip',
      state: 'interrupted',
      receivedBytes: 20,
      totalBytes: 100,
      startedAt: '2026-12-20T11:00:00.000Z',
      fileExists: false,
      temporary: false,
    });
    expect(downloads[0]!.item).not.toHaveProperty('filePath');
    expect(downloads[1]!.item).toMatchObject({
      id: '7', fileName: 'report.txt', state: 'complete', fileExists: true,
    });
    expect(downloads[1]!.filePath).toBe(existingPath);
  });

  it('识别旧版 Playwright 临时文件，并支持按记录 ID 重新定位路径', async () => {
    const temporaryDir = join(dir, 'playwright-artifacts-abc');
    mkdirSync(temporaryDir, { recursive: true });
    const temporaryPath = join(temporaryDir, 'uuid-without-extension');
    writeFileSync(temporaryPath, 'old');
    insertDownload({ id: 3, fileName: 'uuid-without-extension', targetPath: temporaryPath });

    const all = await readDownloadHistory({ userDataDir });
    expect(all[0]!.item.temporary).toBe(true);

    const selected = await readDownloadHistory({ userDataDir, downloadId: '3' });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.filePath).toBe(temporaryPath);
    expect(await readDownloadHistory({ userDataDir, downloadId: '999' })).toEqual([]);
  });

  it('环境目录清理后可读取加密状态中的 History 快照', async () => {
    const filePath = join(dir, 'snapshot-report.csv');
    writeFileSync(filePath, 'a,b');
    insertDownload({ id: 1, fileName: 'snapshot-report.csv', targetPath: filePath });
    const snapshot: BrowserHistorySnapshot = {
      database: readFileSync(databasePath).toString('base64'),
    };
    rmSync(userDataDir, { recursive: true, force: true });

    const downloads = await readDownloadHistory({
      userDataDir,
      snapshot,
      downloadId: '1',
    });
    expect(downloads[0]!.item.fileName).toBe('snapshot-report.csv');
    expect(downloads[0]!.item.fileExists).toBe(true);
  });

  it('运行中的 WAL 数据库通过可写临时副本恢复最新提交', async () => {
    const writer = new DatabaseSync(databasePath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      const filePath = join(dir, 'wal-report.txt');
      writeFileSync(filePath, 'wal');
      const startedAt = BigInt(Date.parse('2026-12-20T10:30:00.000Z')) * 1000n +
        CHROME_EPOCH_OFFSET_US;
      writer.prepare(`
        INSERT INTO downloads
          (id, current_path, target_path, start_time, received_bytes, total_bytes, state)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(1, filePath, filePath, startedAt, 3, 3, 1);

      const downloads = await readDownloadHistory({ userDataDir });
      expect(downloads).toHaveLength(1);
      expect(downloads[0]!.item.fileName).toBe('wal-report.txt');
    } finally {
      writer.close();
    }
  });

  it('没有 History 时返回空列表，损坏快照返回明确错误码', async () => {
    rmSync(userDataDir, { recursive: true, force: true });
    expect(await readDownloadHistory({ userDataDir })).toEqual([]);
    await expect(readDownloadHistory({
      userDataDir,
      snapshot: { database: 'not-valid-base64' },
    })).rejects.toMatchObject({
      code: 'E_DOWNLOAD_HISTORY_UNAVAILABLE',
      retryable: false,
    });
  });
});
