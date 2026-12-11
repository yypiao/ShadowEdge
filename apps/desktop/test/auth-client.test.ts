import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthSessionInfo } from '@shadowedge/core';
import { AuthClient, normalizeAuthServerUrl } from '../src/main/services/auth-client.js';
import { SecureJsonStore } from '../src/main/services/secure-store.js';

function authGrant(accessToken: string, refreshToken: string, accessExpiresAt = Date.now() + 60_000) {
  const now = new Date().toISOString();
  return {
    accessToken,
    refreshToken,
    session: {
      user: {
        id: 'user', email: 'user@example.com', displayName: 'User', status: 'active',
        createdAt: now, updatedAt: now,
      },
      workspace: { id: 'workspace', ownerUserId: 'user', createdAt: now },
      deviceId: 'device-one',
      accessExpiresAt: new Date(accessExpiresAt).toISOString(),
    },
  };
}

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

  it('登录遇到可恢复的服务故障时自动重试并成功', async () => {
    let attempts = 0;
    server = createServer((request, response) => {
      if (request.url !== '/v1/auth/login') {
        response.writeHead(404).end();
        return;
      }
      attempts += 1;
      if (attempts <= 2) {
        request.socket.destroy();
        return;
      }
      request.resume();
      request.on('end', () => {
        const now = new Date().toISOString();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          accessToken: 'access-token',
          refreshToken: 'refresh-token',
          session: {
            user: {
              id: 'user', email: 'user@example.com', displayName: 'User', status: 'active',
              createdAt: now, updatedAt: now,
            },
            workspace: { id: 'workspace', ownerUserId: 'user', createdAt: now },
            deviceId: 'device-one',
            accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const client = new AuthClient(new SecureJsonStore(dir, 'auth-test'), () => 'device-one', url, 1);

    await expect(client.login({ email: 'user@example.com', password: 'secret' }))
      .resolves.toMatchObject({ deviceId: 'device-one' });
    expect(attempts).toBe(3);
  });

  it('账号密码错误时不重复提交登录请求', async () => {
    let attempts = 0;
    server = createServer((request, response) => {
      attempts += 1;
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        code: 'E_INVALID_CREDENTIALS', message: '邮箱或密码错误', retryable: false,
      }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const client = new AuthClient(new SecureJsonStore(dir, 'auth-test'), () => 'device-one', url, 1);

    await expect(client.login({ email: 'user@example.com', password: 'wrong' }))
      .rejects.toMatchObject({ code: 'E_INVALID_CREDENTIALS' });
    expect(attempts).toBe(1);
  });

  it('持续无法连接时完成全部尝试后返回服务不可用', async () => {
    let attempts = 0;
    server = createServer((request) => {
      attempts += 1;
      request.socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const client = new AuthClient(new SecureJsonStore(dir, 'auth-test'), () => 'device-one', url, 1);

    await expect(client.checkServer()).rejects.toMatchObject({ code: 'E_AUTH_SERVICE_UNAVAILABLE' });
    expect(attempts).toBe(3);
  });

  it('并发请求遇到过期 access token 时只执行一次刷新', async () => {
    let refreshCalls = 0;
    const protectedCalls: string[] = [];
    server = createServer((request, response) => {
      if (request.url === '/v1/auth/refresh') {
        refreshCalls += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(authGrant('new-access', 'new-refresh')));
        return;
      }
      if (request.url === '/resource-a' || request.url === '/resource-b') {
        if (request.headers.authorization !== 'Bearer new-access') {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ code: 'E_AUTH_REQUIRED', message: '请重新登录' }));
          return;
        }
        protectedCalls.push(request.url);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const store = new SecureJsonStore(dir, 'auth-test');
    store.write('session', authGrant('old-access', 'old-refresh', Date.now() - 60_000));
    const client = new AuthClient(store, () => 'device-one', url);

    await expect(Promise.all([
      client.authorized('/resource-a'),
      client.authorized('/resource-b'),
    ])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(refreshCalls).toBe(1);
    expect(protectedCalls).toEqual(['/resource-a', '/resource-b']);
  });

  it('旧刷新请求失败时不得删除另一个请求已保存的新会话', async () => {
    let refreshCalls = 0;
    server = createServer((request, response) => {
      if (request.url === '/v1/auth/refresh') {
        refreshCalls += 1;
        const call = refreshCalls;
        setTimeout(() => {
          if (call === 1) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(authGrant('new-access', 'new-refresh')));
          } else {
            response.writeHead(401, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ code: 'E_AUTH_SESSION_EXPIRED', message: '会话已撤销' }));
          }
        }, call === 1 ? 10 : 60);
        return;
      }
      if (request.url === '/resource') {
        response.writeHead(request.headers.authorization === 'Bearer new-access' ? 200 : 401,
          { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    const store = new SecureJsonStore(dir, 'auth-test');
    store.write('session', authGrant('old-access', 'old-refresh', Date.now() - 60_000));
    const first = new AuthClient(store, () => 'device-one', url);
    const second = new AuthClient(store, () => 'device-one', url);

    const results = await Promise.allSettled([
      first.authorized('/resource'),
      second.authorized('/resource'),
    ]);
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    expect(results.some((result) => result.status === 'rejected')).toBe(true);
    expect(first.getSession()).toBeDefined();
    await expect(first.authorized('/resource')).resolves.toEqual({ ok: true });
  });
});
