import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createConsoleLogger,
  ShadowEdgeError,
  type BrowserProfile,
  type BrowserStorageState,
  type ConfigurationResourcePayload,
  type ProfileGroup,
} from '@shadowedge/core';
import { EnvelopeCrypto } from '@shadowedge/crypto';
import { BrowserKernel, type KernelDriver } from '@shadowedge/kernel';
import { createHandlers, type Handlers } from '../src/main/handlers.js';
import { AccountRepository } from '../src/main/services/account-repository.js';
import { ConfigurationTransfer } from '../src/main/services/configuration-transfer.js';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { GroupRepository } from '../src/main/services/group-repository.js';
import { KernelRuntimeService } from '../src/main/services/kernel-runtime.js';
import { AuditLog, SessionRepository } from '../src/main/services/local-records.js';
import { managedProfilePath } from '../src/main/services/profile-directory.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';
import { ProxyRepository } from '../src/main/services/proxy-repository.js';
import { RpaRepository } from '../src/main/services/rpa-repository.js';
import { StorageStateRepository } from '../src/main/services/storage-state-repository.js';
import {
  openWorkspaceBackup,
  recoverWorkspaceBackupDirectories,
  restoreWorkspaceBackup,
  type WorkspaceBackupDeps,
} from '../src/main/services/workspace-backup.js';

const PASSPHRASE = 'workspace backup passphrase';
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('全工作区本地加密备份与灾难恢复', () => {
  let dir: string;
  let handle: ShadowEdgeDb;
  let profiles: ProfileRepository;
  let groups: GroupRepository;
  let proxies: ProxyRepository;
  let accounts: AccountRepository;
  let rpa: RpaRepository;
  let states: StorageStateRepository;
  let transfer: ConfigurationTransfer;
  let kernel: BrowserKernel;
  let handlers: Handlers;
  let backupDeps: WorkspaceBackupDeps;
  let savedContents: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-workspace-backup-'));
    handle = openDatabase(':memory:');
    handle.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('local_workspace_id', 'workspace-backup-test');
    const crypto = new EnvelopeCrypto('77'.repeat(32));
    profiles = new ProfileRepository(handle);
    groups = new GroupRepository(handle);
    proxies = new ProxyRepository(handle, crypto);
    accounts = new AccountRepository(handle, crypto);
    rpa = new RpaRepository(handle, crypto);
    states = new StorageStateRepository(handle, crypto);
    const driver: KernelDriver = {
      name: 'workspace-backup-test',
      launch: async ({ profile }) => ({
        profileId: profile.id,
        startedAt: new Date().toISOString(),
        onExit: () => undefined,
        close: async () => undefined,
      }),
    };
    kernel = new BrowserKernel({ drivers: [driver] });
    transfer = new ConfigurationTransfer({
      db: handle,
      profileRepo: profiles,
      proxyRepo: proxies,
      accountRepo: accounts,
      groupRepo: groups,
      rpaRepo: rpa,
      profilesDir: join(dir, 'profiles'),
      localWorkspaceId: 'workspace-backup-test',
    });
    savedContents = '';
    handlers = createHandlers({
      ipCheckUrl: 'about:blank',
      logger: createConsoleLogger({ test: 'workspace-backup' }),
      emit: () => undefined,
      profileRepo: profiles,
      groupRepo: groups,
      proxyRepo: proxies,
      accountRepo: accounts,
      rpaRepo: rpa,
      storageStateRepo: states,
      audit: new AuditLog(handle),
      sessions: new SessionRepository(handle),
      kernelRuntime: new KernelRuntimeService(join(dir, 'config'), {}),
      kernel,
      probeProxyHealth: async (proxyId) => ({
        proxyId,
        checkedAt: new Date().toISOString(),
        reachable: true,
        exitIp: '203.0.113.10',
        geo: { country: 'Singapore', countryCode: 'SG', timezone: 'Asia/Singapore', latitude: 1.35, longitude: 103.82 },
      }),
      configurationTransfer: transfer,
      db: handle,
      profilesDir: join(dir, 'profiles'),
      rpaArtifactsDir: join(dir, 'rpa'),
      saveProfileBackup: async (_fileName, contents) => {
        savedContents = contents;
        return join(dir, 'workspace.sebackup');
      },
      readProfileBackup: async () => savedContents,
    });
    backupDeps = {
      db: handle,
      transfer,
      profileRepo: profiles,
      storageStateRepo: states,
      kernel,
      profilesDir: join(dir, 'profiles'),
    };
  });

  afterEach(async () => {
    await kernel.closeAll();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('密文不泄密，预览无副作用，确认后恢复全部配置、秘密和登录态', async () => {
    const source = await createPopulatedWorkspace();
    const exported = await handlers['workspace:exportBackup']({ passphrase: PASSPHRASE, includeLoginState: true });
    expect(exported.saved).toBe(true);
    expect(exported.summary).toEqual({
      profileCount: 1,
      proxyCount: 2,
      groupCount: 1,
      accountCount: 1,
      passkeyCount: 1,
      workflowCount: 1,
      scheduleCount: 1,
      routeCount: 1,
      loginStateCount: 1,
      cookieCount: 1,
    });
    for (const secret of ['proxy-password', 'account-password', TOTP_SECRET, 'workspace-passkey-private-key', 'workspace-passkey-user-handle', 'schedule-secret', 'cookie-secret', 'local-secret']) {
      expect(savedContents).not.toContain(secret);
    }

    const beforePreview = JSON.stringify(transfer.list());
    const preview = await handlers['workspace:previewBackup']({ passphrase: PASSPHRASE, contents: savedContents });
    expect(preview.opened).toBe(true);
    expect(preview.backup?.includesLoginState).toBe(true);
    expect(preview.backup?.summary).toEqual(exported.summary);
    expect(preview.currentProfileCount).toBe(1);
    expect(JSON.stringify(transfer.list())).toBe(beforePreview);

    await handlers['profile:update']({ id: source.profile.id, patch: { name: '被修改的环境' } });
    await handlers['account:upsert']({
      ...source.account,
      password: 'changed-account-password',
      totpSecret: undefined,
    });
    await expect(handlers['workspace:restoreBackup']({ ticket: preview.ticket!, replaceLocal: false }))
      .rejects.toMatchObject({ code: 'E_BACKUP_INVALID' });
    expect(profiles.get(source.profile.id)?.name).toBe('被修改的环境');

    const staleDirectory = managedProfilePath(dir + '/profiles', source.profile.id);
    mkdirSync(staleDirectory, { recursive: true });
    writeFileSync(join(staleDirectory, 'stale-state'), 'must-not-win');
    const restored = await handlers['workspace:restoreBackup']({ ticket: preview.ticket!, replaceLocal: true });
    expect(restored.restored).toBe(true);
    expect(restored.summary).toEqual(exported.summary);
    expect(profiles.get(source.profile.id)?.name).toBe('工作区店铺');
    expect(profiles.get(source.profile.id)?.groupId).toBe(source.group.id);
    expect(groups.get(source.group.id)?.name).toBe('美区店铺');
    expect(proxies.reveal(source.primaryProxy.id)).toBe('proxy-password');
    expect(accounts.reveal(source.account.id)).toMatchObject({
      password: 'account-password',
      totpSecret: TOTP_SECRET,
    });
    expect(accounts.passkeys.list(source.account.id)).toEqual([source.passkey]);
    expect(accounts.passkeys.reveal(source.passkey.id)).toMatchObject({
      privateKey: 'workspace-passkey-private-key', userHandle: 'workspace-passkey-user-handle', signCount: 4,
    });
    expect(rpa.getWorkflow(source.workflow.id)?.name).toBe('备份工作流');
    expect(rpa.getScheduleInputs(source.workflow.id)).toEqual({ token: 'schedule-secret' });
    expect(rpa.listSchedules()[0]?.enabled).toBe(false);
    expect(profiles.listProxyResourceRoutes(source.profile.id)).toHaveLength(1);
    expect(states.reveal(source.profile.id)).toEqual(source.state);
    expect(existsSync(staleDirectory)).toBe(false);
    await expect(handlers['workspace:restoreBackup']({ ticket: preview.ticket!, replaceLocal: true }))
      .rejects.toMatchObject({ code: 'E_BACKUP_INVALID', message: expect.stringContaining('预览已过期') });
  }, 30000);

  it('默认不包含登录态，恢复后不会留下旧浏览器快照', async () => {
    const source = await createPopulatedWorkspace();
    const exported = await handlers['workspace:exportBackup']({ passphrase: PASSPHRASE, includeLoginState: false });
    expect(exported.summary.loginStateCount).toBe(0);
    expect(exported.summary.cookieCount).toBe(0);
    const preview = await handlers['workspace:previewBackup']({ passphrase: PASSPHRASE, contents: savedContents });
    expect(preview.backup?.includesLoginState).toBe(false);
    await handlers['workspace:restoreBackup']({ ticket: preview.ticket!, replaceLocal: true });
    expect(states.reveal(source.profile.id)).toBeUndefined();
  }, 30000);

  it('错误口令和损坏文件被拒绝，运行中的环境阻止恢复', async () => {
    const source = await createPopulatedWorkspace();
    await handlers['workspace:exportBackup']({ passphrase: PASSPHRASE, includeLoginState: false });
    await expect(handlers['workspace:previewBackup']({ passphrase: 'wrong wrong wrong wrong', contents: savedContents }))
      .rejects.toMatchObject({ code: 'E_BACKUP_INVALID' });
    await expect(handlers['workspace:previewBackup']({ passphrase: PASSPHRASE, contents: '{broken' }))
      .rejects.toMatchObject({ code: 'E_BACKUP_INVALID' });
    const preview = await handlers['workspace:previewBackup']({ passphrase: PASSPHRASE, contents: savedContents });
    await kernel.launch({ ...source.profile, proxyId: undefined, backupProxyId: undefined }, {});
    await expect(handlers['workspace:restoreBackup']({ ticket: preview.ticket!, replaceLocal: true }))
      .rejects.toMatchObject({ code: 'E_PROFILE_BUSY' });
    expect(profiles.get(source.profile.id)?.name).toBe('工作区店铺');
    await kernel.closeAll();
    await expect(restoreWorkspaceBackup({ ...backupDeps, hasPendingLaunches: () => true }, openWorkspaceBackup(savedContents, PASSPHRASE), true))
      .rejects.toMatchObject({ code: 'E_PROFILE_BUSY' });
    expect(profiles.get(source.profile.id)?.name).toBe('工作区店铺');
  }, 30000);

  it('数据库写入失败会回滚整个替换，不会留下半份工作区', async () => {
    const source = await createPopulatedWorkspace();
    await handlers['workspace:exportBackup']({ passphrase: PASSPHRASE, includeLoginState: true });
    const opened = openWorkspaceBackup(savedContents, PASSPHRASE);
    const originalGroup = opened.resources.find((resource): resource is Extract<ConfigurationResourcePayload, { resourceType: 'profile-group' }> =>
      resource.resourceType === 'profile-group')!;
    const duplicateNameGroup: ProfileGroup = { ...originalGroup.value, id: 'duplicate-group-id' };
    opened.resources.push({ resourceType: 'profile-group', resourceId: duplicateNameGroup.id, value: duplicateNameGroup });
    const before = JSON.stringify(transfer.list());
    await expect(restoreWorkspaceBackup(backupDeps, opened, true)).rejects.toMatchObject({ code: 'E_BACKUP_INVALID' });
    expect(JSON.stringify(transfer.list())).toBe(before);
    expect(profiles.get(source.profile.id)?.name).toBe('工作区店铺');
    expect(accounts.reveal(source.account.id).password).toBe('account-password');
    expect(states.reveal(source.profile.id)).toEqual(source.state);
  }, 30000);

  it('崩溃恢复能区分已提交与未提交的浏览器目录隔离', () => {
    const profilesDir = join(dir, 'profiles');
    const committed = join(profilesDir, '.workspace-restore-committed');
    const uncommitted = join(profilesDir, '.workspace-restore-uncommitted');
    mkdirSync(join(committed, 'old-profile'), { recursive: true });
    mkdirSync(join(uncommitted, 'current-profile'), { recursive: true });
    writeFileSync(join(committed, 'old-profile', 'state'), 'old');
    writeFileSync(join(uncommitted, 'current-profile', 'state'), 'current');
    handle.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)')
      .run('workspace_restore_quarantine:committed', 'committed');

    recoverWorkspaceBackupDirectories(handle, profilesDir);

    expect(existsSync(committed)).toBe(false);
    expect(existsSync(uncommitted)).toBe(false);
    expect(readFileSync(join(profilesDir, 'current-profile', 'state'), 'utf8')).toBe('current');
    expect(existsSync(join(profilesDir, 'old-profile'))).toBe(false);
    expect(handle.db.prepare('SELECT value FROM meta WHERE key=?').get('workspace_restore_quarantine:committed')).toBeUndefined();
  });

  async function createPopulatedWorkspace() {
    const group = await handlers['profileGroup:save']({ name: '美区店铺', color: '#1976d2' });
    const primaryProxy = await handlers['proxy:upsert']({
      id: 'primary-proxy', orgId: 'local', label: '主代理', protocol: 'http', host: '127.0.0.1', port: 8101,
      username: 'proxy-user', password: 'proxy-password', tags: ['backup'],
    });
    const backupProxy = await handlers['proxy:upsert']({
      id: 'backup-proxy', orgId: 'local', label: '备用代理', protocol: 'socks5', host: '127.0.0.2', port: 8102, tags: [],
    });
    const profile = await handlers['profile:create']({
      name: '工作区店铺', groupId: group.id, proxyId: primaryProxy.id, backupProxyId: backupProxy.id,
      fingerprintSeed: 'workspace-backup-profile', startupUrls: ['https://example.com/dashboard'],
    });
    await handlers['profile:upsertProxyResourceRoute']({
      profileId: profile.id, scheme: 'https', host: 'api.example.com', port: 443, mode: 'backup-only',
    });
    const account = await handlers['account:upsert']({
      profileId: profile.id, label: '店铺账号', origin: 'https://example.com', username: 'alice@example.com',
      usernameSelector: '#email', passwordSelector: '#password', password: 'account-password',
      totp: { selector: '#otp', digits: 6, period: 30 }, totpSecret: TOTP_SECRET,
    });
    const passkey = accounts.passkeys.create(account, {
      credentialId: 'workspace-passkey-credential', isResidentCredential: true, rpId: 'example.com',
      privateKey: 'workspace-passkey-private-key', userHandle: 'workspace-passkey-user-handle', signCount: 4,
      userName: 'workspace-user', userDisplayName: 'Workspace User', backupEligibility: false, backupState: false,
    });
    const workflow = await handlers['rpa:save']({
      name: '备份工作流',
      graph: { entry: 'extract', nodes: { extract: { id: 'extract', kind: 'extract', params: { selector: '#result', key: 'result' } } } },
    });
    await handlers['rpa:setSchedule']({
      workflowId: workflow.id, profileIds: [profile.id], intervalMinutes: 60, enabled: false,
      inputs: { token: 'schedule-secret' },
    });
    const state: BrowserStorageState = {
      cookies: [{ name: 'session', value: 'cookie-secret', domain: '.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
      origins: [{ origin: 'https://example.com', localStorage: [{ name: 'login', value: 'local-secret' }] }],
      sessionStorage: [{ url: 'https://example.com/dashboard', origin: 'https://example.com', items: [{ name: 'draft', value: 'session-secret' }] }],
      openTabs: ['https://example.com/dashboard'],
    };
    states.save(profile.id, state);
    return { group, primaryProxy, backupProxy, profile, account, passkey, workflow, state };
  }
});
