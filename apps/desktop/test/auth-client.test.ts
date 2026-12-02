import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthSessionInfo } from '@shadowedge/core';
import { AuthClient, normalizeAuthServerUrl } from '../src/main/services/auth-client.js';
import { SecureJsonStore } from '../src/main/services/secure-store.js';

describe('账号服务主机配置', () => {
  let dir: string;
  let previousInsecureStore: string | undefined;
  let previousServerUrl: string | undefined;
  let server: Server | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-auth-client-'));
    previousInsecureStore = process.env.SHADOWEDGE_INSECURE_SECRET_STORE;
    previousServerUrl = process.env.SHADOWEDGE_SERVER_URL;
    delete process.env.SHADOWEDGE_SERVER_URL;
    process.env.SHADOWEDGE_INSECURE_SECRET_STORE = '1';
  });

  afterEach(async () => {
    if (previousInsecureStore === undefined) delete process.env.SHADOWEDGE_INSECURE_SECRET_STORE;
    else process.env.SHADOWEDGE_INSECURE_SECRET_STORE = previousInsecureStore;
    if (previousServerUrl === undefined) delete process.env.SHADOWEDGE_SERVER_URL;
    else process.env.SHADOWEDGE_SERVER_URL = previousServerUrl;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('默认使用公共账号服务', () => {
    const client = new AuthClient(new SecureJsonStore(dir, 'auth-test'), () => 'device-one');
    expect(client.getServerConfig()).toEqual({ url: 'https://br.lankun.xyz', source: 'default' });
  });

  it('规范化地址，保存自定义主机并在重启客户端后保留', () => {
    const store = new SecureJsonStore(dir, 'auth-test');
    const client = new AuthClient(store, () => 'device-one', 'http://127.0.0.1:8787');
    expect(client.getServerConfig()).toEqual({ url: 'http://127.0.0.1:8787', source: 'environment' });
    expect(client.setServerConfig({ url: ' http://192.168.50.83:8787/ ' }))
      .toEqual({ url: 'http://192.168.50.83:8787', source: 'custom' });
    expect(new AuthClient(store, () => 'device-one').getServerConfig()).toEqual({
      url: 'http://192.168.50.83:8787', source: 'custom',
    });
    expect(() => normalizeAuthServerUrl('https://user:pass@example.com')).toThrow();
    expect(() => normalizeAuthServerUrl('https://example.com/path')).toThrow();
    expect(() => normalizeAuthServerUrl('file:///tmp/server')).toThrow();
  });

  it('切换主机时清除旧令牌，避免凭据发送到新主机', () => {
    const store = new SecureJsonStore(dir, 'auth-test');
    const client = new AuthClient(store, () => 'device-one', 'http://127.0.0.1:8787');
    const now = new Date().toISOString();
    const session: AuthSessionInfo = {
      user: {
        id: 'user', email: 'user@example.com', displayName: 'User', status: 'active',
        createdAt: now, updatedAt: now,
      },
      workspace: { id: 'workspace', ownerUserId: 'user', createdAt: now },
      deviceId: 'device-one', accessExpiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    store.write('session', { session, accessToken: 'old-access', refreshToken: 'old-refresh' });
    expect(client.getSession()).toEqual(session);
    client.setServerConfig({ url: 'http://192.168.50.83:8787' });
    expect(client.getSession()).toBeUndefined();
  });

  it('通过主进程检查真实主机健康状态', async () => {
    server = createServer((request, response) => {
      response.writeHead(request.url === '/healthz' ? 200 : 404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: request.url === '/healthz' ? 'ok' : 'missing' }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const client = new AuthClient(new SecureJsonStore(dir, 'auth-test'), () => 'device-one', url);
    await expect(client.checkServer()).resolves.toEqual({ url, status: 'ok' });
  });
});
