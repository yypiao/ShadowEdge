import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsoleLogger, type RpaRun } from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

describe('RPA 工作流与运行历史持久化', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let repository: RpaRepository;
  let handlers: Handlers;
  let opened: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-rpa-persistence-'));
    handle = openDatabase(':memory:');
    repository = new RpaRepository(handle);
    opened = [];
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'rpa-persistence' }),
      emit: () => undefined,
      profileRepo: new ProfileRepository(handle),
      groupRepo: new GroupRepository(handle),
      proxyRepo: new ProxyRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      accountRepo: new AccountRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      rpaRepo: repository,
      storageStateRepo: new StorageStateRepository(handle, new EnvelopeCrypto('00'.repeat(32))),
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      rpaArtifactsDir: join(dir, 'artifacts'),
      profilesDir: join(dir, 'profiles'),
      openArtifact: async (path) => {
        opened.push(path);
      },
    });
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('保存工作流并递增版本，删除后不再列出', async () => {
    const input = {
      name: '登录检查',
      graph: {
        entry: 'open',
        nodes: {
          open: { id: 'open', kind: 'navigate' as const, params: { url: 'https://example.com' } },
        },
      },
    };
    const created = await handlers['rpa:save'](input);
    expect(created.version).toBe(1);
    const updated = await handlers['rpa:save']({ ...input, id: created.id, name: '登录检查 v2' });
    expect(updated.version).toBe(2);
    expect(updated.id).toBe(created.id);
    expect(await handlers['rpa:list'](undefined)).toEqual([updated]);

    await handlers['rpa:delete'](created.id);
    expect(await handlers['rpa:list'](undefined)).toEqual([]);
    await expect(handlers['rpa:delete'](created.id)).rejects.toMatchObject({
      code: 'E_RPA_WORKFLOW_NOT_FOUND',
    });
  });

  it('运行历史可独立读取，产物打开限制在对应运行目录', async () => {
    const runId = 'persisted-run';
    const screenshot = join(dir, 'artifacts', runId, 'result.png');
    const run: RpaRun = {
      id: runId,
      workflowId: 'workflow-1',
      profileId: 'profile-1',
      status: 'failed',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      outputs: { greeting: 'Hello Ada' },
      failure: {
        nodeId: 'submit',
        nodeKind: 'click',
        errorCode: 'E_RPA_EXECUTION',
        attempt: 3,
        pageUrl: 'https://example.com/checkout',
        screenshotUri: screenshot,
      },
      artifacts: [
        { kind: 'screenshot', uri: screenshot },
        { kind: 'log', uri: join(dir, 'outside.log') },
      ],
    };
    repository.saveRun(run);

    expect(await handlers['rpa:get'](runId)).toEqual(run);
    expect(await handlers['rpa:listRuns']({ limit: 10 })).toEqual([run]);
    await handlers['rpa:openArtifact']({ runId, uri: screenshot });
    expect(opened).toEqual([screenshot]);
    await expect(
      handlers['rpa:openArtifact']({ runId, uri: join(dir, 'outside.log') }),
    ).rejects.toMatchObject({ code: 'E_PERMISSION_DENIED' });
    expect(opened).toEqual([screenshot]);
  });

  it('migration 12 保留历史运行，并在重启后恢复失败诊断', () => {
    const path = join(dir, 'legacy.db');
    const legacy = openDatabase(path);
    const legacyRun: RpaRun = {
      id: 'legacy-run',
      workflowId: 'workflow-1',
      profileId: 'profile-1',
      status: 'failed',
      artifacts: [],
    };
    new RpaRepository(legacy).saveRun(legacyRun);
    legacy.close();

    // 模拟 T49 前的数据库：已有运行历史，但没有 failure 列和 migration 12。
    const raw = new DatabaseSync(path);
    raw.exec('ALTER TABLE rpa_runs DROP COLUMN failure');
    raw.prepare('DELETE FROM schema_migrations WHERE id = 12').run();
    raw.close();

    const migrated = openDatabase(path);
    expect(migrated.db.prepare('SELECT name FROM schema_migrations WHERE id = 12').get()).toEqual({
      name: 'rpa_run_failure_diagnostic',
    });
    expect(new RpaRepository(migrated).getRun(legacyRun.id)).toMatchObject(legacyRun);
    expect(new RpaRepository(migrated).getRun(legacyRun.id)?.failure).toBeUndefined();

    const failure: NonNullable<RpaRun['failure']> = {
      nodeId: 'wait-for-result',
      nodeKind: 'waitFor',
      errorCode: 'E_RPA_TIMEOUT',
      attempt: 2,
      pageUrl: 'https://example.com/result',
    };
    new RpaRepository(migrated).saveRun({ ...legacyRun, failure });
    migrated.close();

    const reopened = openDatabase(path);
    expect(new RpaRepository(reopened).getRun(legacyRun.id)?.failure).toEqual(failure);
    reopened.close();
  });

  it('定时配置通过 IPC 持久化，并随工作流删除级联清理', async () => {
    const profile = await handlers['profile:create']({
      name: 'scheduled-profile',
      fingerprintSeed: 'scheduled-profile',
    });
    const workflow = await handlers['rpa:save']({
      name: '定时工作流',
      graph: { entry: 'wait', nodes: { wait: { id: 'wait', kind: 'wait', params: { ms: 0 } } } },
    });
    const schedule = await handlers['rpa:setSchedule']({
      workflowId: workflow.id,
      profileIds: [profile.id, profile.id],
      intervalMinutes: 5,
      enabled: true,
    });
    expect(schedule.profileIds).toEqual([profile.id]);
    expect(schedule.enabled).toBe(true);
    expect(await handlers['rpa:listSchedules'](undefined)).toEqual([schedule]);
    const disabled = await handlers['rpa:setSchedule']({ ...schedule, enabled: false });
    expect(disabled.enabled).toBe(false);
    await handlers['rpa:delete'](workflow.id);
    expect(await handlers['rpa:listSchedules'](undefined)).toEqual([]);
  });

  it('重启恢复只中断未完成的运行', () => {
    const base: RpaRun = {
      id: 'queued',
      workflowId: 'workflow-1',
      profileId: 'profile-1',
      status: 'queued',
      artifacts: [],
    };
    repository.saveRun(base);
    repository.saveRun({ ...base, id: 'running', status: 'running' });
    repository.saveRun({ ...base, id: 'done', status: 'succeeded' });

    expect(repository.recoverActiveRuns()).toBe(2);
    expect(repository.getRun('queued')).toMatchObject({ status: 'failed' });
    expect(repository.getRun('running')).toMatchObject({ status: 'failed' });
    expect(repository.getRun('done')?.status).toBe('succeeded');
    expect(repository.getRun('queued')?.finishedAt).toBeDefined();
    expect(repository.recoverActiveRuns()).toBe(0);
  });
});
