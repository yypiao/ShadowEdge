import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createConsoleLogger,
  type BrowserProfile,
  type ErrorCode,
  type RpaRun,
  type RpaWorkflow,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { localWorkspaceId, openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import type { RpaScheduler } from '../src/main/services/rpa-scheduler.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';

const FOREIGN_WORKSPACE = 'workspace-not-current';

async function expectCode(operation: Promise<unknown>, code: ErrorCode): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code });
}

describe('G0.3 当前工作区资源归属与负向授权', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let handlers: Handlers;
  let kernel: BrowserKernel;
  let profiles: ProfileRepository;
  let proxies: ProxyRepository;
  let accounts: AccountRepository;
  let workflows: RpaRepository;
  let scheduler: RpaScheduler | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-resource-ownership-'));
    handle = openDatabase(':memory:');
    const crypto = new EnvelopeCrypto('42'.repeat(32));
    profiles = new ProfileRepository(handle);
    proxies = new ProxyRepository(handle, crypto);
    accounts = new AccountRepository(handle, crypto);
    workflows = new RpaRepository(handle, crypto);
    scheduler = undefined;
    kernel = new BrowserKernel({ drivers: [] });
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'resource-ownership' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: new GroupRepository(handle),
      proxyRepo: proxies,
      accountRepo: accounts,
      rpaRepo: workflows,
      storageStateRepo: new StorageStateRepository(handle, crypto),
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      kernel,
      onRpaScheduler: (value) => { scheduler = value; },
      rpaArtifactsDir: join(dir, 'artifacts'),
      profilesDir: join(dir, 'profiles'),
    });
  });

  afterEach(async () => {
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function createProfile(name: string): Promise<BrowserProfile> {
    return handlers['profile:create']({ name, platform: 'host', fingerprintSeed: name });
  }

  async function createWorkflow(name: string): Promise<RpaWorkflow> {
    return handlers['rpa:save']({
      name,
      graph: {
        entry: 'open',
        nodes: { open: { id: 'open', kind: 'navigate', params: { url: 'https://example.com' } } },
      },
    });
  }

  function moveProfile(profileId: string, deleted = false): void {
    handle.db.prepare(
      `UPDATE profiles SET workspace_id = ?, org_id = 'foreign-org', owner_id = 'foreign-owner',
       deleted_at = COALESCE(?, deleted_at) WHERE id = ?`,
    ).run(FOREIGN_WORKSPACE, deleted ? new Date().toISOString() : null, profileId);
  }

  it('环境、分组和登录态相关能力拒绝跨工作区 ID，伪造归属字段不会生效', async () => {
    const local = await createProfile('local-profile');
    const foreign = await createProfile('foreign-profile');
    const foreignDeleted = await createProfile('foreign-deleted');
    moveProfile(foreign.id);
    moveProfile(foreignDeleted.id, true);

    expect((await handlers['profile:list'](undefined)).map((profile) => profile.id)).toEqual([local.id]);
    expect((await handlers['profile:list']({ view: 'trash' })).map((profile) => profile.id)).toEqual([]);
    await Promise.all([
      handlers['profile:get'](foreign.id),
      handlers['profile:update']({ id: foreign.id, patch: { name: 'stolen' } }),
      handlers['profile:delete'](foreign.id),
      handlers['profile:launch']({ profileId: foreign.id }),
      handlers['profile:close'](foreign.id),
      handlers['profile:listDownloads']({ profileId: foreign.id }),
      handlers['profile:showDownloadInFolder']({ profileId: foreign.id, downloadId: '1' }),
      handlers['profile:openDownloadsFolder']({ profileId: foreign.id }),
      handlers['profile:openDownloadsPage']({ profileId: foreign.id }),
      handlers['profile:export']({ profileId: foreign.id, passphrase: 'correct-horse-battery' }),
      handlers['profile:exportInventory']({ profileIds: [local.id, foreign.id] }),
      handlers['profileState:listVersions'](foreign.id),
      handlers['profile:restore'](foreignDeleted.id),
      handlers['profile:deletePermanent'](foreignDeleted.id),
    ].map((operation) => expectCode(operation, 'E_PROFILE_NOT_FOUND')));

    const forgedPatch = Object.assign(
      { name: 'local-renamed' },
      { workspaceId: FOREIGN_WORKSPACE, orgId: 'foreign-org', ownerId: 'foreign-owner', sharedWith: ['foreign-user'] },
    );
    const updated = await handlers['profile:update']({ id: local.id, patch: forgedPatch });
    expect(updated).toMatchObject({ orgId: 'local', ownerId: 'local-user', sharedWith: [] });
    expect(profiles.get(local.id)?.workspaceId).not.toBe(FOREIGN_WORKSPACE);

    const group = await handlers['profileGroup:save']({ name: 'foreign-group' });
    handle.db.prepare('UPDATE profile_groups SET workspace_id = ? WHERE id = ?').run(FOREIGN_WORKSPACE, group.id);
    expect(await handlers['profileGroup:list'](undefined)).toEqual([]);
    await expectCode(handlers['profileGroup:delete'](group.id), 'E_PROFILE_GROUP_NOT_FOUND');
    await expectCode(handlers['profileGroup:save']({ id: group.id, name: 'stolen-group' }), 'E_PROFILE_GROUP_NOT_FOUND');
    await expectCode(
      handlers['profile:update']({ id: local.id, patch: { groupId: group.id } }),
      'E_PROFILE_GROUP_NOT_FOUND',
    );
  });

  it('代理读、改、检查、删除和环境引用均限定当前工作区', async () => {
    const local = await handlers['proxy:upsert']({
      id: 'proxy-local', label: 'local', protocol: 'http', host: '127.0.0.1', port: 8080, tags: [],
    });
    const foreign = await handlers['proxy:upsert']({
      id: 'proxy-foreign', label: 'foreign', protocol: 'http', host: '127.0.0.2', port: 8080,
      username: 'foreign-user', password: 'foreign-password', tags: [],
    });
    handle.db.prepare("UPDATE proxies SET workspace_id = ?, org_id = 'foreign-org' WHERE id = ?")
      .run(FOREIGN_WORKSPACE, foreign.id);

    expect((await handlers['proxy:list'](undefined)).map((proxy) => proxy.id)).toEqual([local.id]);
    expect(proxies.get(foreign.id)).toBeUndefined();
    expect(proxies.reveal(foreign.id)).toBeUndefined();
    await Promise.all([
      handlers['proxy:revealSecret'](foreign.id),
      handlers['proxy:delete'](foreign.id),
      handlers['proxy:check'](foreign.id),
      handlers['proxy:upsert']({
        id: foreign.id, label: 'stolen', protocol: 'http', host: '127.0.0.3', port: 8080,
        password: 'replacement', tags: [],
      }),
    ].map((operation) => expectCode(operation, 'E_PROXY_NOT_FOUND')));
    const profile = await createProfile('profile-with-foreign-proxy');
    await expectCode(handlers['profile:update']({
      id: profile.id,
      patch: { proxyId: foreign.id },
    }), 'E_PROXY_NOT_FOUND');

    const forged = Object.assign(
      { id: local.id, label: 'local-updated', protocol: 'http' as const, host: '127.0.0.1', port: 8081, tags: [] },
      { workspaceId: FOREIGN_WORKSPACE, orgId: 'foreign-org' },
    );
    const saved = await handlers['proxy:upsert'](forged);
    expect(saved).toMatchObject({ workspaceId: local.workspaceId, orgId: 'local', label: 'local-updated' });
    const rawForeign = handle.db.prepare('SELECT label, workspace_id FROM proxies WHERE id = ?').get(foreign.id);
    expect(rawForeign).toMatchObject({ label: 'foreign', workspace_id: FOREIGN_WORKSPACE });
  });

  it('账号与 Passkey 通过所属环境继承归属，回收站和自动填充也不能绕过', async () => {
    const localProfile = await createProfile('account-local');
    const foreignProfile = await createProfile('account-foreign');
    const localAccount = await handlers['account:upsert']({
      profileId: localProfile.id, label: 'local-account', origin: 'https://example.com', username: 'local',
      usernameSelector: '#user', passwordSelector: '#password', password: 'local-secret',
    });
    const foreignAccount = await handlers['account:upsert']({
      profileId: foreignProfile.id, label: 'foreign-account', origin: 'https://example.com', username: 'foreign',
      usernameSelector: '#user', passwordSelector: '#password', password: 'foreign-secret',
    });
    const passkey = accounts.passkeys.create(foreignAccount, {
      credentialId: 'foreign-credential', isResidentCredential: true, rpId: 'example.com',
      privateKey: 'foreign-private-key', signCount: 0,
    });
    moveProfile(foreignProfile.id);

    const workspace = await handlers['account:listWorkspace'](undefined);
    expect(workspace.accounts.map((account) => account.id)).toEqual([localAccount.id]);
    expect(accounts.get(foreignAccount.id)).toBeUndefined();
    expect(accounts.passkeys.get(passkey.id)).toBeUndefined();
    await Promise.all([
      handlers['account:list'](foreignProfile.id),
      handlers['account:listDeleted'](foreignProfile.id),
    ].map((operation) => expectCode(operation, 'E_PROFILE_NOT_FOUND')));
    await Promise.all([
      handlers['account:upsert']({
        id: foreignAccount.id, profileId: localProfile.id, label: 'stolen', origin: 'https://example.com',
        username: 'stolen', usernameSelector: '#user', passwordSelector: '#password', password: 'replacement',
      }),
      handlers['account:delete'](foreignAccount.id),
      handlers['account:autofill']({ id: foreignAccount.id }),
      handlers['passkey:list'](foreignAccount.id),
      handlers['passkey:register']({ accountId: foreignAccount.id }),
      handlers['passkey:cancelRegistration']({ accountId: foreignAccount.id }),
    ].map((operation) => expectCode(operation, 'E_ACCOUNT_NOT_FOUND')));
    await expectCode(handlers['passkey:delete']({ id: passkey.id }), 'E_PASSKEY_NOT_FOUND');

    handle.db.prepare('UPDATE account_credentials SET deleted_at = ? WHERE id = ?')
      .run(new Date().toISOString(), foreignAccount.id);
    await expectCode(handlers['account:restore'](foreignAccount.id), 'E_ACCOUNT_NOT_FOUND');
    await expectCode(handlers['account:deletePermanently'](foreignAccount.id), 'E_ACCOUNT_NOT_FOUND');
  });

  it('RPA 只运行当前工作区已保存版本，并隔离工作流、调度、历史和产物', async () => {
    const localProfile = await createProfile('rpa-local');
    const foreignProfile = await createProfile('rpa-foreign');
    const localWorkflow = await createWorkflow('local-workflow');
    const foreignWorkflow = await createWorkflow('foreign-workflow');
    await handlers['rpa:setSchedule']({
      workflowId: foreignWorkflow.id, profileIds: [foreignProfile.id], intervalMinutes: 5, enabled: false,
    });
    const foreignRun: RpaRun = {
      id: 'foreign-run', workflowId: foreignWorkflow.id, profileId: foreignProfile.id,
      status: 'succeeded', artifacts: [], outputs: {},
    };
    workflows.saveRun(foreignRun);
    handle.db.prepare('UPDATE rpa_workflows SET workspace_id = ? WHERE id = ?')
      .run(FOREIGN_WORKSPACE, foreignWorkflow.id);
    handle.db.prepare('UPDATE rpa_runs SET workspace_id = ? WHERE id = ?')
      .run(FOREIGN_WORKSPACE, foreignRun.id);
    moveProfile(foreignProfile.id);

    expect((await handlers['rpa:list'](undefined)).map((workflow) => workflow.id)).toEqual([localWorkflow.id]);
    expect(await handlers['rpa:listSchedules'](undefined)).toEqual([]);
    expect(await handlers['rpa:listRuns']({ limit: 10 })).toEqual([]);
    await Promise.all([
      handlers['rpa:save']({
        id: foreignWorkflow.id, name: 'stolen', graph: foreignWorkflow.graph,
      }),
      handlers['rpa:delete'](foreignWorkflow.id),
      handlers['rpa:run']({ workflowId: foreignWorkflow.id, profileIds: [localProfile.id] }),
      handlers['rpa:setSchedule']({
        workflowId: foreignWorkflow.id, profileIds: [localProfile.id], intervalMinutes: 5, enabled: false,
      }),
    ].map((operation) => expectCode(operation, 'E_RPA_WORKFLOW_NOT_FOUND')));
    await expectCode(
      handlers['rpa:run']({ workflowId: localWorkflow.id, profileIds: [foreignProfile.id] }),
      'E_PROFILE_NOT_FOUND',
    );
    await Promise.all([
      handlers['rpa:get'](foreignRun.id),
      handlers['rpa:cancel'](foreignRun.id),
      handlers['rpa:openArtifact']({ runId: foreignRun.id, uri: join(dir, 'foreign.png') }),
    ].map((operation) => expectCode(operation, 'E_RPA_RUN_NOT_FOUND')));

    const forgedRun = Object.assign(
      { workflowId: localWorkflow.id, profileIds: [localProfile.id] },
      { workflow: foreignWorkflow },
    );
    const [run] = await handlers['rpa:run'](forgedRun);
    expect(run?.workflowId).toBe(localWorkflow.id);
    expect(workflows.getRun(run!.id)?.workflowId).toBe(localWorkflow.id);
  });

  it('删除后的工作流 ID 不恢复旧调度，永久删除后的环境不能恢复', async () => {
    const profile = await createProfile('deleted-profile');
    const workflow = await createWorkflow('deleted-workflow');
    await handlers['rpa:setSchedule']({
      workflowId: workflow.id, profileIds: [profile.id], intervalMinutes: 5, enabled: false,
    });
    await handlers['rpa:delete'](workflow.id);
    await expectCode(
      handlers['rpa:run']({ workflowId: workflow.id, profileIds: [profile.id] }),
      'E_RPA_WORKFLOW_NOT_FOUND',
    );
    const recreated = await handlers['rpa:save']({
      id: workflow.id, name: 'recreated-workflow', graph: workflow.graph,
    });
    expect(recreated.version).toBe(1);
    expect(await handlers['rpa:listSchedules'](undefined)).toEqual([]);

    await handlers['profile:delete'](profile.id);
    await handlers['profile:deletePermanent'](profile.id);
    await expectCode(handlers['profile:restore'](profile.id), 'E_PROFILE_NOT_FOUND');
  });

  it('migration 25 为历史 RPA 回填现有工作区，不制造第二套归属', async () => {
    const sourceProfile = await createProfile('legacy-owner');
    const sourceWorkflow = await createWorkflow('legacy-workflow');
    const path = join(dir, 'legacy-rpa.db');
    const legacy = openDatabase(path);
    const workspaceId = localWorkspaceId(legacy);
    new ProfileRepository(legacy).save(sourceProfile);
    const legacyWorkflows = new RpaRepository(legacy);
    legacyWorkflows.saveWorkflow(sourceWorkflow);
    legacyWorkflows.saveRun({
      id: 'legacy-owned-run', workflowId: sourceWorkflow.id, profileId: sourceProfile.id,
      status: 'succeeded', artifacts: [], outputs: {},
    });
    legacy.close();

    const raw = new DatabaseSync(path);
    raw.exec(`
      DROP INDEX idx_rpa_workflows_workspace;
      DROP INDEX idx_rpa_runs_workspace;
      ALTER TABLE rpa_workflows DROP COLUMN workspace_id;
      ALTER TABLE rpa_runs DROP COLUMN workspace_id;
      DELETE FROM schema_migrations WHERE id = 25;
      DELETE FROM meta WHERE key = 'local_workspace_id';
    `);
    raw.close();

    const migrated = openDatabase(path);
    try {
      expect(localWorkspaceId(migrated)).toBe(workspaceId);
      expect(new ProfileRepository(migrated).get(sourceProfile.id)?.workspaceId).toBe(workspaceId);
      expect(new RpaRepository(migrated).getWorkflow(sourceWorkflow.id)?.workspaceId).toBe(workspaceId);
      expect(new RpaRepository(migrated).getRun('legacy-owned-run')?.id).toBe('legacy-owned-run');
      expect(migrated.db.prepare(
        'SELECT workspace_id FROM rpa_runs WHERE id = ?',
      ).get('legacy-owned-run')).toEqual({ workspace_id: workspaceId });
    } finally {
      migrated.close();
    }
  });

  it('调度排队后环境归属发生变化时拒绝执行，并保留可审计失败记录', async () => {
    const profile = await createProfile('scheduled-before-move');
    const workflow = await createWorkflow('scheduled-before-move');
    await handlers['rpa:setSchedule']({
      workflowId: workflow.id, profileIds: [profile.id], intervalMinutes: 5, enabled: true,
    });
    handle.db.prepare('UPDATE rpa_schedules SET next_run_at = ? WHERE workflow_id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), workflow.id);
    moveProfile(profile.id);

    await scheduler!.tick();
    const runs = await handlers['rpa:listRuns']({ limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      workflowId: workflow.id,
      profileId: profile.id,
      status: 'failed',
      error: '环境不存在或不属于当前工作区',
    });
    expect(kernel.isActive(profile.id)).toBe(false);
  });
});
