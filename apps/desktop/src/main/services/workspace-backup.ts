import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  Uuid,
  WorkspaceBackupEnvelope,
  WorkspaceBackupMetadata,
  WorkspaceBackupSummary,
} from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import { deriveKek, EnvelopeCrypto } from '@shadowedge/crypto';
import type { BrowserKernel } from '@shadowedge/kernel';
import type { ConfigurationTransfer } from './configuration-transfer.js';
import type { ShadowEdgeDb } from './db.js';
import { managedProfilePath } from './profile-directory.js';
import { captureProfileHistory } from './profile-history.js';
import type { ProfileRepository } from './profile-repository.js';
import { captureStorageState } from './profile-state.js';
import type { StorageStateRepository } from './storage-state-repository.js';
import {
  parseWorkspaceBackupPayload,
  summarizeWorkspaceBackup,
  type WorkspaceBackupPayload,
} from './workspace-backup-validation.js';

const KDF_ITERATIONS = 210000;
const QUARANTINE_PREFIX = '.workspace-restore-';
const QUARANTINE_META_PREFIX = 'workspace_restore_quarantine:';

export interface WorkspaceBackupDeps {
  db: ShadowEdgeDb;
  transfer: ConfigurationTransfer;
  profileRepo: ProfileRepository;
  storageStateRepo: StorageStateRepository;
  kernel: BrowserKernel;
  profilesDir: string;
  /** 代理健康检查期间尚未进入内核，但同样不能允许替换其环境。 */
  hasPendingLaunches?: () => boolean;
}

export interface OpenedWorkspaceBackup extends WorkspaceBackupPayload {
  createdAt: string;
  summary: WorkspaceBackupSummary;
}

export async function createWorkspaceBackup(
  deps: WorkspaceBackupDeps,
  input: { passphrase: string; includeLoginState: boolean },
): Promise<{ contents: string; summary: WorkspaceBackupSummary }> {
  requirePassphrase(input.passphrase);
  const resources = deps.transfer.listForBackup();
  const loginStates: OpenedWorkspaceBackup['loginStates'] = [];
  if (input.includeLoginState) {
    const active = new Set(await deps.kernel.listActive());
    for (const resource of resources) {
      if (resource.resourceType !== 'profile') continue;
      const profileId = resource.resourceId;
      if (active.has(profileId)) {
        const state = await captureStorageState(deps.kernel.getAutomationContext(profileId));
        const history = await captureProfileHistory(managedProfilePath(deps.profilesDir, profileId));
        loginStates.push({ profileId, state: history ? { ...state, history } : state });
      } else {
        const state = deps.storageStateRepo.reveal(profileId);
        if (state) loginStates.push({ profileId, state });
      }
    }
  }
  const payload: WorkspaceBackupPayload = { resources, loginStates };
  const summary = summarizeWorkspaceBackup(payload);
  const { kek, salt } = deriveKek(input.passphrase, undefined, KDF_ITERATIONS);
  const sealed = new EnvelopeCrypto(kek).seal(JSON.stringify(payload), 'workspace-backup');
  const envelope: WorkspaceBackupEnvelope = {
    format: 'shadowedge-workspace-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    kdf: { name: 'PBKDF2-SHA256', iterations: KDF_ITERATIONS, salt },
    payload: sealed,
  };
  return { contents: `${JSON.stringify(envelope, null, 2)}\n`, summary };
}

export function openWorkspaceBackup(contents: string, passphrase: string): OpenedWorkspaceBackup {
  requirePassphrase(passphrase);
  const envelope = parseEnvelope(contents);
  try {
    const { kek } = deriveKek(passphrase, envelope.kdf.salt, envelope.kdf.iterations);
    const plaintext = new EnvelopeCrypto(kek).unseal(
      envelope.payload.ciphertext,
      envelope.payload.wrappedKey,
      envelope.payload.iv,
      'workspace-backup',
    );
    const payload = parseWorkspaceBackupPayload(JSON.parse(plaintext));
    return { ...payload, createdAt: envelope.createdAt, summary: summarizeWorkspaceBackup(payload) };
  } catch (error) {
    throw new ShadowEdgeError('E_BACKUP_INVALID', '备份口令错误或文件已损坏', { cause: error });
  }
}

export function workspaceBackupMetadata(backup: OpenedWorkspaceBackup): WorkspaceBackupMetadata {
  return {
    createdAt: backup.createdAt,
    includesLoginState: backup.loginStates.length > 0,
    summary: backup.summary,
  };
}

export async function restoreWorkspaceBackup(
  deps: WorkspaceBackupDeps,
  backup: OpenedWorkspaceBackup,
  replaceLocal: boolean,
): Promise<WorkspaceBackupSummary> {
  if (!replaceLocal) {
    throw new ShadowEdgeError('E_BACKUP_INVALID', '请先确认用备份替换当前工作区');
  }
  const active = await deps.kernel.listActive();
  if (active.length > 0 || deps.hasPendingLaunches?.()) {
    throw new ShadowEdgeError('E_PROFILE_BUSY', '仍有环境正在运行或启动，请全部停止后再恢复工作区');
  }

  const trash = deps.profileRepo.list({ view: 'trash' });
  const currentProfiles = [...deps.profileRepo.list(), ...trash];
  const backupProfileIds = backup.resources.flatMap((resource) =>
    resource.resourceType === 'profile' ? [resource.resourceId] : []);
  const directoryIds = [...new Set([...currentProfiles.map((profile) => profile.id), ...backupProfileIds])];
  const operationId = randomUUID();
  const quarantine = resolve(deps.profilesDir, `${QUARANTINE_PREFIX}${operationId}`);
  const markerKey = `${QUARANTINE_META_PREFIX}${operationId}`;
  const moved: Uuid[] = [];
  mkdirSync(deps.profilesDir, { recursive: true });
  mkdirSync(quarantine);
  try {
    deps.db.transaction(() => {
      for (const profile of trash) deps.profileRepo.delete(profile.id);
      deps.transfer.replaceAll(backup.resources);
      for (const profileId of backupProfileIds) deps.storageStateRepo.delete(profileId);
      for (const item of backup.loginStates) deps.storageStateRepo.save(item.profileId, item.state);
      deps.db.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run(markerKey, operationId);
      for (const profileId of directoryIds) {
        const target = managedProfilePath(deps.profilesDir, profileId);
        if (!existsSync(target)) continue;
        renameSync(target, join(quarantine, profileId));
        moved.push(profileId);
      }
    });
  } catch (error) {
    restoreQuarantinedDirectories(deps.profilesDir, quarantine, moved);
    rmSync(quarantine, { recursive: true, force: true });
    throw new ShadowEdgeError('E_BACKUP_INVALID', '恢复失败，当前工作区未更改', { cause: error });
  }

  // 提交后才清理旧目录；若进程此刻退出，启动恢复会依据事务内标记安全收口。
  try {
    rmSync(quarantine, { recursive: true, force: true });
    deps.db.db.prepare('DELETE FROM meta WHERE key=?').run(markerKey);
  } catch {
    // 留待下次启动清理，不能把已经成功的恢复误报为失败。
  }
  return backup.summary;
}

/** 崩溃发生在事务前则归还目录，发生在提交后则清除旧目录。 */
export function recoverWorkspaceBackupDirectories(db: ShadowEdgeDb, profilesDir: string): void {
  if (!existsSync(profilesDir)) return;
  const markers = new Map(
    db.db.prepare('SELECT key,value FROM meta WHERE key LIKE ?').all(`${QUARANTINE_META_PREFIX}%`)
      .map((row) => [String(row.key), String(row.value)]),
  );
  const quarantines = new Set(
    readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(QUARANTINE_PREFIX))
      .map((entry) => entry.name.slice(QUARANTINE_PREFIX.length)),
  );
  for (const [key, operationId] of markers) {
    if (!quarantines.has(operationId)) db.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  }
  for (const operationId of quarantines) {
    const quarantine = resolve(profilesDir, `${QUARANTINE_PREFIX}${operationId}`);
    const markerKey = `${QUARANTINE_META_PREFIX}${operationId}`;
    if (markers.get(markerKey) === operationId) {
      rmSync(quarantine, { recursive: true, force: true });
      db.db.prepare('DELETE FROM meta WHERE key=?').run(markerKey);
      continue;
    }
    const ids = readdirSync(quarantine, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    restoreQuarantinedDirectories(profilesDir, quarantine, ids);
    rmSync(quarantine, { recursive: true, force: true });
  }
}

function restoreQuarantinedDirectories(profilesDir: string, quarantine: string, profileIds: Uuid[]): void {
  for (const profileId of [...profileIds].reverse()) {
    const source = join(quarantine, profileId);
    if (!existsSync(source)) continue;
    const target = managedProfilePath(profilesDir, profileId);
    if (existsSync(target)) {
      throw new ShadowEdgeError('E_INTERNAL', '恢复旧浏览器目录时发现目标已存在，请保留现场并联系支持');
    }
    renameSync(source, target);
  }
}

function requirePassphrase(passphrase: string): void {
  if (passphrase.length < 12) {
    throw new ShadowEdgeError('E_BACKUP_INVALID', '备份口令至少需要 12 个字符');
  }
}

function parseEnvelope(contents: string): WorkspaceBackupEnvelope {
  try {
    const value: unknown = JSON.parse(contents);
    if (!isRecord(value) || value.format !== 'shadowedge-workspace-backup' || value.version !== 1 ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      !isRecord(value.kdf) || value.kdf.name !== 'PBKDF2-SHA256' ||
      !Number.isInteger(value.kdf.iterations) || Number(value.kdf.iterations) < 100000 ||
      Number(value.kdf.iterations) > 2000000 || typeof value.kdf.salt !== 'string' ||
      !/^[0-9a-f]{32}$/.test(value.kdf.salt) || !isRecord(value.payload) ||
      typeof value.payload.ciphertext !== 'string' || typeof value.payload.wrappedKey !== 'string' ||
      typeof value.payload.iv !== 'string') throw new Error('invalid envelope');
    return {
      format: 'shadowedge-workspace-backup',
      version: 1,
      createdAt: value.createdAt,
      kdf: {
        name: 'PBKDF2-SHA256',
        iterations: Number(value.kdf.iterations),
        salt: value.kdf.salt,
      },
      payload: {
        ciphertext: value.payload.ciphertext,
        wrappedKey: value.payload.wrappedKey,
        iv: value.payload.iv,
      },
    };
  } catch (error) {
    throw new ShadowEdgeError('E_BACKUP_INVALID', '不是有效的 ShadowEdge 工作区备份文件', { cause: error });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
