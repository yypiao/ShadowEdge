import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ShadowEdgeError,
  type BrowserHistorySnapshot,
  type ProfileDownloadItem,
  type ProfileDownloadState,
} from '@shadowedge/core';
import { allRows } from './db.js';

const CHROME_EPOCH_OFFSET_US = 11_644_473_600_000_000n;
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

interface DownloadRow {
  id: string;
  current_path: string;
  target_path: string;
  start_time: string | number | bigint;
  received_bytes: string | number | bigint;
  total_bytes: string | number | bigint;
  state: number;
}

export interface ResolvedDownload {
  item: ProfileDownloadItem;
  /** 仅主进程使用；渲染层只能拿到 item。 */
  filePath?: string;
}

function historyUnavailable(cause: unknown): ShadowEdgeError {
  return new ShadowEdgeError(
    'E_DOWNLOAD_HISTORY_UNAVAILABLE',
    '暂时无法读取该环境的下载记录，请稍后重试',
    { retryable: true, cause },
  );
}

function chromeTimeToIso(value: DownloadRow['start_time']): string | undefined {
  try {
    const microseconds = BigInt(value);
    if (microseconds <= CHROME_EPOCH_OFFSET_US) return undefined;
    const milliseconds = Number((microseconds - CHROME_EPOCH_OFFSET_US) / 1000n);
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  } catch {
    return undefined;
  }
}

function byteCount(value: DownloadRow['received_bytes']): number {
  try {
    const count = Number(BigInt(value));
    return Number.isFinite(count) && count >= 0 ? count : 0;
  } catch {
    return 0;
  }
}

function downloadState(state: number): ProfileDownloadState {
  switch (state) {
    case 0: return 'in_progress';
    case 1: return 'complete';
    case 2: return 'cancelled';
    default: return 'interrupted';
  }
}

function isTemporaryArtifact(path: string): boolean {
  const normalized = path.replaceAll('\\', '/');
  return normalized.includes('/playwright-artifacts-') ||
    normalized.includes('/.download-artifacts/');
}

function toResolvedDownload(row: DownloadRow): ResolvedDownload {
  const candidates = [row.current_path, row.target_path]
    .filter((path): path is string => typeof path === 'string' && path.length > 0);
  const filePath = candidates.find((path) => existsSync(path));
  const displayPath = row.target_path || row.current_path;
  const rawName = displayPath ? basename(displayPath) : '';
  const fileName = rawName.replace(/\.crdownload$/i, '') || '未命名下载';
  const total = byteCount(row.total_bytes);
  return {
    item: {
      id: String(row.id),
      fileName,
      state: downloadState(Number(row.state)),
      receivedBytes: byteCount(row.received_bytes),
      ...(total > 0 ? { totalBytes: total } : {}),
      startedAt: chromeTimeToIso(row.start_time),
      fileExists: filePath !== undefined,
      temporary: candidates.some(isTemporaryArtifact),
    },
    filePath,
  };
}

function openSnapshotDatabase(
  directory: string,
  snapshot: BrowserHistorySnapshot,
): string {
  const databasePath = join(directory, 'History');
  const database = Buffer.from(snapshot.database, 'base64');
  if (database.length === 0 || database.length > MAX_HISTORY_BYTES ||
    database.toString('base64') !== snapshot.database) {
    throw new ShadowEdgeError('E_DOWNLOAD_HISTORY_UNAVAILABLE', '下载历史快照已损坏');
  }
  writeFileSync(databasePath, database, { mode: 0o600 });
  if (snapshot.journal) {
    const journal = Buffer.from(snapshot.journal, 'base64');
    if (journal.length > MAX_HISTORY_BYTES ||
      journal.toString('base64') !== snapshot.journal) {
      throw new ShadowEdgeError('E_DOWNLOAD_HISTORY_UNAVAILABLE', '下载历史日志已损坏');
    }
    writeFileSync(join(directory, 'History-journal'), journal, { mode: 0o600 });
  }
  return databasePath;
}

function copyLiveDatabase(userDataDir: string, directory: string): string | undefined {
  const source = join(userDataDir, 'Default', 'History');
  if (!existsSync(source)) return undefined;
  const destination = join(directory, 'History');
  try {
    copyFileSync(source, destination);
    chmodSync(destination, 0o600);
    // -shm 是共享内存索引，复制运行中的旧索引反而可能读不到已提交的 WAL。
    // 临时副本以可写方式打开，让 SQLite 自行恢复 WAL 或回滚日志。
    for (const suffix of ['-wal', '-journal']) {
      const auxiliary = `${source}${suffix}`;
      if (!existsSync(auxiliary)) continue;
      const target = `${destination}${suffix}`;
      copyFileSync(auxiliary, target);
      chmodSync(target, 0o600);
    }
  } catch (error) {
    throw historyUnavailable(error);
  }
  return destination;
}

/**
 * Chromium 运行时可能独占 History，不能直接打开。复制主库及 WAL 到临时目录后读取；
 * 环境正常关闭且目录已清理时，改用加密存储状态中的 History 快照。
 */
export async function readDownloadHistory(options: {
  userDataDir: string;
  snapshot?: BrowserHistorySnapshot;
  downloadId?: string;
}): Promise<ResolvedDownload[]> {
  const directory = mkdtempSync(join(tmpdir(), 'shadowedge-download-history-'));
  let database: DatabaseSync | undefined;
  try {
    const databasePath = copyLiveDatabase(options.userDataDir, directory) ??
      (options.snapshot ? openSnapshotDatabase(directory, options.snapshot) : undefined);
    if (!databasePath) return [];

    database = new DatabaseSync(databasePath, { timeout: 2000 });
    const table = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'downloads'",
    ).get();
    if (!table) return [];

    const rows = options.downloadId
      ? allRows<DownloadRow>(database, `
          SELECT CAST(id AS TEXT) AS id, current_path, target_path,
                 CAST(start_time AS TEXT) AS start_time,
                 CAST(received_bytes AS TEXT) AS received_bytes,
                 CAST(total_bytes AS TEXT) AS total_bytes, state
          FROM downloads
          WHERE CAST(id AS TEXT) = ?
          LIMIT 1
        `, options.downloadId)
      : allRows<DownloadRow>(database, `
          SELECT CAST(id AS TEXT) AS id, current_path, target_path,
                 CAST(start_time AS TEXT) AS start_time,
                 CAST(received_bytes AS TEXT) AS received_bytes,
                 CAST(total_bytes AS TEXT) AS total_bytes, state
          FROM downloads
          ORDER BY start_time DESC, id DESC
          LIMIT 100
        `);

    return rows.map(toResolvedDownload);
  } catch (error) {
    if (error instanceof ShadowEdgeError) throw error;
    throw historyUnavailable(error);
  } finally {
    database?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
