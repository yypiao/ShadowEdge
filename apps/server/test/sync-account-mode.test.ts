import { describe, expect, it } from 'vitest';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { generateDeviceKeyPair, unwrapWorkspaceKeyForDevice } from '@shadowedge/crypto';
import { PersonalSyncService, type AuthContext } from '../src/services/sync-service.js';
import { WorkspaceKeyVault } from '../src/services/workspace-key-vault.js';

describe('账号模式设备同步授权', () => {
  it('两个登录设备都无需恢复密钥，并获得同一工作区密钥', async () => {
    const vault = new WorkspaceKeyVault('33'.repeat(32));
    const state = {
      latest_change_seq: 0, active_snapshot_id: null, recovery_wrapped_key: null, recovery_key_hint: null,
      key_mode: 'account', managed_workspace_key: null as string | null,
    };
    const deviceKeys = new Map<string, string>();
    const connection = {
      beginTransaction: async () => undefined,
      commit: async () => undefined,
      rollback: async () => undefined,
      release: () => undefined,
      query: async () => [[{ ...state }]],
      execute: async (sql: string, params: unknown[]) => {
        if (sql.includes('SET managed_workspace_key=')) state.managed_workspace_key = String(params[0]);
        if (sql.includes('INSERT INTO sync_devices')) deviceKeys.set(String(params[1]), String(params[2]));
        return [{ affectedRows: 1 }];
      },
    } as PoolConnection;
    const pool = {
      getConnection: async () => connection,
      execute: async () => [{ affectedRows: 1 }],
      query: async (sql: string) => {
        if (sql.includes('FROM sync_workspace_state')) return [[{ ...state }]];
        if (sql.includes('FROM sync_devices')) return [[{ wrapped_workspace_key: deviceKeys.get(currentDeviceId) ?? null }]];
        throw new Error(`未预期的查询：${sql}`);
      },
    } as Pool;
    const service = new PersonalSyncService(pool, vault);
    const workspaceId = crypto.randomUUID();
    const first = generateDeviceKeyPair();
    const second = generateDeviceKeyPair();
    let currentDeviceId = '';

    const register = async (device: typeof first) => {
      currentDeviceId = device.publicKey.x;
      const auth: AuthContext = { userId: crypto.randomUUID(), workspaceId, deviceId: currentDeviceId, sessionId: crypto.randomUUID() };
      return service.registerDevice(auth, { publicKey: JSON.stringify(device.publicKey) });
    };

    const firstState = await register(first);
    const secondState = await register(second);
    const firstWrapped = deviceKeys.get(first.publicKey.x);
    const secondWrapped = deviceKeys.get(second.publicKey.x);
    expect(firstState).toMatchObject({ keyMode: 'account', keyStatus: 'ready' });
    expect(secondState).toMatchObject({ keyMode: 'account', keyStatus: 'ready' });
    expect(firstWrapped).toBeDefined();
    expect(secondWrapped).toBeDefined();
    const firstWorkspaceKey = unwrapWorkspaceKeyForDevice(firstWrapped!, first.privateKey);
    const secondWorkspaceKey = unwrapWorkspaceKeyForDevice(secondWrapped!, second.privateKey);
    expect(firstWorkspaceKey).toBe(secondWorkspaceKey);
    expect(secondWorkspaceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(state.managed_workspace_key).toBeTruthy();
    expect(state.managed_workspace_key).not.toContain(secondWorkspaceKey);
    expect(state.recovery_wrapped_key).toBeNull();
    expect(vault.open(state.managed_workspace_key!)).toBe(secondWorkspaceKey);
  });
});
