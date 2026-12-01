import { randomUUID } from 'node:crypto';
import { EnvelopeCrypto, generateDeviceKeyPair, generateRecoveryKey, generateWorkspaceKey, wrapWorkspaceKeyForDevice, wrapWorkspaceKeyForRecovery, unwrapWorkspaceKeyForDevice } from '../packages/crypto/dist/index.js';
import { hashSyncManifest, sealSyncObject, unsealSyncObject } from '../packages/sync/dist/index.js';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^\s*([A-Z][A-Z0-9_]*)=(.*)\s*$/);
  if (!match || process.env[match[1]] !== undefined) continue;
  process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
}
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL 未配置');
const base = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:8787';
const accountMode = process.env.SMOKE_ACCOUNT_MODE === '1';
const email = `smoke-${randomUUID()}@example.com`;
const password = randomUUID();
async function request(path, { method = 'GET', body, token } = {}) {
  const response = await fetch(base + path, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const value = await response.json();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${value.code ?? 'unknown'}`);
  return value;
}
let userId;
const pool = mysql.createPool({ uri: process.env.DATABASE_URL, connectionLimit: 2, charset: 'utf8mb4', supportBigNumbers: true, timezone: 'Z' });
try {
  await request('/v1/auth/register', { method: 'POST', body: { email, displayName: 'Smoke', password } });
  let grant = await request('/v1/auth/login', { method: 'POST', body: { email, password, device: { deviceId: randomUUID(), name: 'Smoke', platform: 'macos' } } });
  userId = grant.session.user.id;
  const workspaceId = grant.session.workspace.id;
  const device = generateDeviceKeyPair();
  let workspaceKey;
  if (accountMode) {
    const registration = await request('/v1/personal-sync/devices/current', { method: 'PUT', token: grant.accessToken, body: {
      publicKey: JSON.stringify(device.publicKey),
    } });
    if (registration.keyMode !== 'account' || !registration.wrappedWorkspaceKey) throw new Error('account key registration failed');
    workspaceKey = unwrapWorkspaceKeyForDevice(registration.wrappedWorkspaceKey, device.privateKey);
  } else {
    workspaceKey = generateWorkspaceKey();
    const recoveryKey = generateRecoveryKey();
    await request('/v1/personal-sync/devices/current', { method: 'PUT', token: grant.accessToken, body: {
      publicKey: JSON.stringify(device.publicKey), wrappedWorkspaceKey: wrapWorkspaceKeyForDevice(workspaceKey, device.publicKey),
      recoveryWrappedKey: wrapWorkspaceKeyForRecovery(workspaceKey, recoveryKey, workspaceId), recoveryKeyHint: 'smoke',
    } });
  }
  const crypto = new EnvelopeCrypto(workspaceKey);
  const secret = `ShadowEdge Smoke Secret ${randomUUID()}`;
  const object = sealSyncObject(crypto, workspaceId, 'profile', randomUUID(), 1, { name: ' smoke-only ', secret });
  const objects = [object];
  const manifestHash = hashSyncManifest(objects);
  const idempotencyKey = randomUUID();
  const binding = await request('/v1/personal-sync/bindings', { method: 'POST', token: grant.accessToken, body: {
    localWorkspaceId: randomUUID(), deviceId: grant.session.deviceId, idempotencyKey, configSchemaVersion: 1, manifestHash,
    resourceCounts: { profiles: 1, proxies: 0, profileGroups: 0, rpaWorkflows: 0 },
  } });
  const snapshot = await request('/v1/personal-sync/snapshots', { method: 'POST', token: grant.accessToken, body: { idempotencyKey, expectedBaseChangeSeq: 0, manifestHash, objects } });
  const committed = await request(`/v1/personal-sync/snapshots/${snapshot.snapshotId}/commit`, { method: 'POST', token: grant.accessToken, body: { manifestHash } });
  await request(`/v1/personal-sync/bindings/${binding.id}/confirm`, { method: 'POST', token: grant.accessToken, body: { manifestHash } });
  const pulled = await request('/v1/personal-sync/changes?after=0&limit=20', { token: grant.accessToken });
  if (unsealSyncObject(crypto, pulled.objects[0]).secret !== secret || committed.latestChangeSeq !== 1) throw new Error('sync roundtrip failed');
  const previousRefreshToken = grant.refreshToken;
  grant = await request('/v1/auth/refresh', { method: 'POST', body: { refreshToken: previousRefreshToken } });
  await request('/v1/personal-sync/state', { token: grant.accessToken });
  let reuseRejected = false;
  try { await request('/v1/auth/refresh', { method: 'POST', body: { refreshToken: previousRefreshToken } }); }
  catch (error) { reuseRejected = String(error).includes('E_AUTH_SESSION_EXPIRED'); }
  if (!reuseRejected) throw new Error('refresh token reuse was not rejected');
  let revoked = false;
  try { await request('/v1/auth/refresh', { method: 'POST', body: { refreshToken: grant.refreshToken } }); }
  catch (error) { revoked = String(error).includes('E_AUTH_SESSION_EXPIRED'); }
  if (!revoked) throw new Error('session was not revoked after token reuse');
  const [leaks] = await pool.query('SELECT COUNT(*) AS count FROM sync_objects WHERE workspace_id=? AND ciphertext LIKE ?', [workspaceId, `%${secret}%`]);
  if (Number(leaks[0].count) !== 0) throw new Error('plaintext leaked');
  const [keyLeaks] = await pool.query('SELECT COUNT(*) AS count FROM sync_workspace_state WHERE workspace_id=? AND managed_workspace_key LIKE ?', [workspaceId, `%${workspaceKey}%`]);
  if (Number(keyLeaks[0].count) !== 0) throw new Error('workspace key stored in plaintext');
  console.log(`SMOKE_OK mode=${accountMode ? 'account' : 'recovery'} auth+rotation+reuse-revocation+binding+encrypted snapshot+pull; plaintext leaks=0`);
} finally {
  if (userId) {
    await pool.execute('DELETE o FROM sync_objects o JOIN personal_workspaces w ON w.id=o.workspace_id WHERE w.owner_user_id=?', [userId]);
    await pool.execute('DELETE d FROM sync_devices d JOIN personal_workspaces w ON w.id=d.workspace_id WHERE w.owner_user_id=?', [userId]);
    await pool.execute('DELETE b FROM configuration_bindings b WHERE b.user_id=?', [userId]);
    await pool.execute('DELETE s FROM sync_snapshots s JOIN personal_workspaces w ON w.id=s.workspace_id WHERE w.owner_user_id=?', [userId]);
    await pool.execute('DELETE s FROM sync_workspace_state s JOIN personal_workspaces w ON w.id=s.workspace_id WHERE w.owner_user_id=?', [userId]);
    await pool.execute('DELETE r FROM refresh_tokens r JOIN auth_sessions s ON s.id=r.session_id WHERE s.user_id=?', [userId]);
    await pool.execute('DELETE FROM auth_sessions WHERE user_id=?', [userId]);
    await pool.execute('DELETE FROM devices WHERE user_id=?', [userId]);
    await pool.execute('DELETE FROM personal_workspaces WHERE owner_user_id=?', [userId]);
    await pool.execute('DELETE FROM users WHERE id=?', [userId]);
  }
  await pool.end();
}
