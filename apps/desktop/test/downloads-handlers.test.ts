import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConsoleLogger, type BrowserProfile } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('下载 IPC 编排', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let kernel: BrowserKernel;
  let handlers: Handlers;
  let storageStateRepo: StorageStateRepository;
  let profile: BrowserProfile;
  let historyPath: string;
  const revealDownload = vi.fn();
  const openDownloadsFolder = vi.fn();

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-download-handlers-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('66'.repeat(32));
    storageStateRepo = new StorageStateRepository(handle, crypto);
    kernel = new BrowserKernel({ drivers: [] });
    revealDownload.mockReset();
    openDownloadsFolder.mockReset();
    handlers = createHandlers({
      logger: createConsoleLogger({ test: 'downloads-handlers' }),
      emit: () => undefined,
      profileRepo: new ProfileRepository(handle),
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, crypto),
      accountRepo: new AccountRepository(handle, crypto),
      rpaRepo: new RpaRepository(handle),
      storageStateRepo,
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      kernel,
      profilesDir: join(dir, 'profiles'),
      downloadsDir: join(dir, 'user-downloads'),
      revealDownload,
      openDownloadsFolder,
    });
    profile = await handlers['profile:create']({
      name: 'download-handler', fingerprintSeed: 'download-handler',
    });
    const defaultDir = join(profile.storage.userDataDir, 'Default');
    mkdirSync(defaultDir, { recursive: true });
    historyPath = join(defaultDir, 'History');
    const database = new DatabaseSync(historyPath);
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
    database.prepare(`
      INSERT INTO downloads
        (id, current_path, target_path, start_time, received_bytes, total_bytes, state)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(1, join(dir, 'present.txt'), join(dir, 'present.txt'), 0, 5, 5, 1);
    database.prepare(`
      INSERT INTO downloads
        (id, current_path, target_path, start_time, received_bytes, total_bytes, state)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(2, join(dir, 'missing.txt'), join(dir, 'missing.txt'), 0, 5, 5, 1);
    database.close();
    writeFileSync(join(dir, 'present.txt'), 'hello');
  });

  afterEach(async () => {
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('只暴露安全元数据，按记录 ID 定位文件并反馈缺失记录', async () => {
    const items = await handlers['profile:listDownloads']({ profileId: profile.id });
    expect(items).toHaveLength(2);
    expect(items.find((item) => item.id === '1')).toMatchObject({
      fileName: 'present.txt', fileExists: true,
    });
    expect(items[0]).not.toHaveProperty('filePath');

    await handlers['profile:showDownloadInFolder']({ profileId: profile.id, downloadId: '1' });
    expect(revealDownload).toHaveBeenCalledWith(join(dir, 'present.txt'));

    await expect(handlers['profile:showDownloadInFolder']({
      profileId: profile.id, downloadId: '2',
    })).rejects.toMatchObject({ code: 'E_DOWNLOAD_FILE_MISSING' });
    await expect(handlers['profile:showDownloadInFolder']({
      profileId: profile.id, downloadId: 'not-a-number',
    })).rejects.toMatchObject({ code: 'E_DOWNLOAD_NOT_FOUND' });

    await handlers['profile:openDownloadsFolder']({ profileId: profile.id });
    expect(openDownloadsFolder).toHaveBeenCalledWith(join(dir, 'user-downloads'));

    rmSync(join(dir, 'user-downloads'), { recursive: true, force: true });
    writeFileSync(join(dir, 'user-downloads'), 'blocked');
    await expect(handlers['profile:openDownloadsFolder']({ profileId: profile.id }))
      .rejects.toMatchObject({ code: 'E_DOWNLOAD_OPEN_FAILED', retryable: true });
    rmSync(join(dir, 'user-downloads'), { force: true });
    await expect(handlers['profile:openDownloadsPage']({ profileId: profile.id }))
      .rejects.toMatchObject({ code: 'E_PROFILE_NOT_RUNNING' });
  });

  it('环境目录清理后从加密快照读取，仍可按 ID 定位原下载文件', async () => {
    const snapshot = { database: readFileSync(historyPath).toString('base64') };
    storageStateRepo.save(profile.id, { cookies: [], origins: [], history: snapshot });
    rmSync(profile.storage.userDataDir, { recursive: true, force: true });

    const items = await handlers['profile:listDownloads']({ profileId: profile.id });
    expect(items).toHaveLength(2);
    await handlers['profile:showDownloadInFolder']({ profileId: profile.id, downloadId: '1' });
    expect(revealDownload).toHaveBeenCalledWith(join(dir, 'present.txt'));
  });
});
