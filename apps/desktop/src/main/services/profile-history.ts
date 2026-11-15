import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserHistorySnapshot } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';

const MAX_HISTORY_FILE_BYTES = 64 * 1024 * 1024;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

function historyError(message: string, cause?: unknown): ShadowEdgeError {
  return new ShadowEdgeError('E_STORAGE_STATE_FAILED', message, { retryable: true, cause });
}

function decode(value: string, label: string, allowEmpty = false): Buffer {
  // 在 base64 解码前先限制输入，避免损坏的备份造成大额内存分配。
  if (value.length > Math.ceil(MAX_HISTORY_FILE_BYTES / 3) * 4 + 4 ||
    value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw historyError(`历史${label}快照格式或大小无效`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || bytes.length > MAX_HISTORY_FILE_BYTES ||
    (!allowEmpty && bytes.length === 0)) {
    throw historyError(`历史${label}快照格式或大小无效`);
  }
  if (!allowEmpty && !bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw historyError(`历史${label}不是有效的 Chromium SQLite 数据库`);
  }
  return bytes;
}

async function readSnapshotFile(path: string, label: string, allowEmpty = false): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_HISTORY_FILE_BYTES || (!allowEmpty && info.size === 0)) {
      throw historyError(`历史${label}文件大小无效`);
    }
    const bytes = await readFile(path);
    return bytes.toString('base64');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 浏览器完全关闭后读取，避免复制正在写入的 SQLite 数据库。 */
export async function captureProfileHistory(profileDir: string): Promise<BrowserHistorySnapshot | undefined> {
  const defaultDir = join(profileDir, 'Default');
  const database = await readSnapshotFile(join(defaultDir, 'History'), '数据库');
  if (!database) return undefined;
  decode(database, '数据库');
  const journal = await readSnapshotFile(join(defaultDir, 'History-journal'), '日志', true);
  if (journal) decode(journal, '日志', true);
  return { database, ...(journal === undefined ? {} : { journal }) };
}

/**
 * 只在原数据目录不存在时调用。先写临时目录再原子改名，避免启动失败后留下半个 History 文件。
 */
export async function restoreProfileHistory(
  profileDir: string,
  snapshot: BrowserHistorySnapshot | undefined,
): Promise<void> {
  if (!snapshot) return;
  const database = decode(snapshot.database, '数据库');
  const journal = snapshot.journal === undefined ? undefined : decode(snapshot.journal, '日志', true);
  const parent = join(profileDir, '..');
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(join(parent, '.history-restore-'));
  try {
    const defaultDir = join(temporary, 'Default');
    await mkdir(defaultDir, { recursive: true });
    await writeFile(join(defaultDir, 'History'), database, { mode: 0o600, flag: 'wx' });
    if (journal) await writeFile(join(defaultDir, 'History-journal'), journal, { mode: 0o600, flag: 'wx' });
    await rename(temporary, profileDir);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw historyError('历史记录恢复失败，请重试', error);
  }
}

export function isValidProfileHistorySnapshot(value: unknown): value is BrowserHistorySnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { database?: unknown; journal?: unknown };
  if (typeof candidate.database !== 'string' ||
    (candidate.journal !== undefined && typeof candidate.journal !== 'string')) return false;
  try {
    decode(candidate.database, '数据库');
    if (candidate.journal !== undefined) decode(candidate.journal, '日志', true);
    return true;
  } catch {
    return false;
  }
}
