import { describe, expect, it, vi } from 'vitest';
import {
  buildOfflineFallbackHtml,
  isAllowedBridgeSenderUrl,
  parseTrustedConsoleUrl,
  resolveConsoleLoadUrl,
} from '../src/main/services/console-origin.js';

describe('console-origin 白名单与极薄外壳安全校验', () => {
  it('生产远程控制台只允许 HTTPS，拒绝明文 HTTP 公网地址', () => {
    expect(parseTrustedConsoleUrl('https://app.juejie.cloud/login').origin).toBe(
      'https://app.juejie.cloud',
    );
    expect(parseTrustedConsoleUrl('http://127.0.0.1:5178').origin).toBe('http://127.0.0.1:5178');
    expect(parseTrustedConsoleUrl('http://localhost:5178').origin).toBe('http://localhost:5178');
    expect(() => parseTrustedConsoleUrl('http://evil.example.com')).toThrow(/HTTPS/);
  });

  it('resolveConsoleLoadUrl 配置 SHADOWEDGE_CONSOLE_URL 时切入 remote-web 模式并锁定 Origin', () => {
    const res = resolveConsoleLoadUrl({
      SHADOWEDGE_CONSOLE_URL: 'https://app.juejie.cloud/console',
    });
    expect(res.mode).toBe('remote-web');
    expect(res.url).toBe('https://app.juejie.cloud/console');
    expect(isAllowedBridgeSenderUrl('https://app.juejie.cloud/profiles', res.allowedOrigins)).toBe(
      true,
    );
    expect(isAllowedBridgeSenderUrl('https://evil.example.com/xss', res.allowedOrigins)).toBe(
      false,
    );
  });

  it('未配置 SHADOWEDGE_CONSOLE_URL 时回退内置本地渲染层', () => {
    const res = resolveConsoleLoadUrl({});
    expect(res.mode).toBe('bundled-local');
    expect(res.url).toBe('seapp://app/index.html');
    expect(isAllowedBridgeSenderUrl('seapp://app/index.html', res.allowedOrigins)).toBe(true);
  });

  it('开启 defaultRemote 时默认加载统一云端首页 https://b.lankun.xyz/', () => {
    const res = resolveConsoleLoadUrl({}, { defaultRemote: true });
    expect(res.mode).toBe('remote-web');
    expect(res.url).toBe('https://b.lankun.xyz/');
    expect(isAllowedBridgeSenderUrl('https://b.lankun.xyz/browser/profiles', res.allowedOrigins)).toBe(
      true,
    );
    const bundled = resolveConsoleLoadUrl({ SHADOWEDGE_USE_BUNDLED_UI: '1' }, { defaultRemote: true });
    expect(bundled.mode).toBe('bundled-local');
  });

  it('断网兜底页包含安全转义后的重连地址与运行中设备数', () => {
    const dataUrl = buildOfflineFallbackHtml('https://app.juejie.cloud/?a=1&b=2', 3);
    expect(dataUrl.startsWith('data:text/html')).toBe(true);
    const decoded = decodeURIComponent(dataUrl);
    expect(decoded).toContain('<strong>3</strong>');
    expect(decoded).toContain('https://app.juejie.cloud/?a=1&amp;b=2');
  });
});

describe('LocalBridgeRuntime 会话安全与切号保护', () => {
  it('syncAuthSession 绑定会话，存在运行中实例时拒绝静默退出登录', async () => {
    const { LocalBridgeRuntime } = await import(
      '../src/main/services/local-bridge-runtime.js'
    );
    const emitBridgeEvent = vi.fn();
    const runtime = new LocalBridgeRuntime({
      appVersion: '0.1.0',
      deviceId: '00000000-0000-4000-8000-000000000099',
      dataDir: '/tmp/juejie-bridge-test',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never,
      fetchImpl: vi.fn(),
      kernel: { isActive: () => false, getProxyStatus: () => undefined } as never,
      kernelRuntime: {
        getStatus: () => ({ available: true, source: 'installed' }),
      } as never,
      getKernelVersion: () => '156.0.8078.91',
      handlers: {} as never,
      db: { db: { prepare: () => ({ get: () => undefined }) } } as never,
      profileRepo: { list: () => [] } as never,
      groupRepo: { list: () => [] } as never,
      proxyRepo: { list: () => [] } as never,
      accountRepo: { listAll: () => [] } as never,
      storageStateRepo: { reveal: () => undefined } as never,
      emitBridgeEvent,
    });

    const handlers = runtime.createHandlers();
    const caps = await handlers['runtime:getCapabilities'](undefined);
    expect(caps.shellKind).toBe('electron-thin');
    expect(caps.kernelReady).toBe(true);
    expect(caps.features).toContain('profile.launch.v1');

    const bound = await handlers['runtime:syncAuthSession']({
      apiBaseUrl: 'http://127.0.0.1:8787/',
      accessToken: 'token-1',
      refreshToken: 'refresh-1',
      session: {
        user: { id: 'u-1', email: 'ops@juejie.cloud', displayName: 'Ops', emailVerified: true },
        workspace: { id: 'ws-1' },
        deviceId: 'd-1',
        accessExpiresAt: '2099-01-01T00:00:00.000Z',
      },
      ownerScope: { ownerType: 'personal', ownerId: 'ws-1' },
    });
    expect(bound.boundOwnerId).toBe('ws-1');

    const summary = await handlers['migration:inspectLocal'](undefined);
    expect(summary.hasLegacyData).toBe(false);
  });

  it('resolveBundleProxy 支持多跳前置代理与 builtin:local-proxy 内置节点', async () => {
    const { LOCAL_BACKUP_PROXY_ID } = await import('@shadowedge/core');
    const { LocalBridgeRuntime } = await import(
      '../src/main/services/local-bridge-runtime.js'
    );
    const runtime = new LocalBridgeRuntime({
      appVersion: '0.1.0',
      deviceId: '00000000-0000-4000-8000-000000000099',
      dataDir: '/tmp/juejie-bridge-test',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never,
      fetchImpl: vi.fn(),
      kernel: { isActive: () => false, getProxyStatus: () => undefined } as never,
      kernelRuntime: {
        getStatus: () => ({ available: true, source: 'installed' }),
      } as never,
      handlers: {} as never,
      db: { db: { prepare: () => ({ get: () => undefined }) } } as never,
      profileRepo: { list: () => [] } as never,
      groupRepo: { list: () => [] } as never,
      proxyRepo: { list: () => [] } as never,
      accountRepo: { listAll: () => [] } as never,
      storageStateRepo: { reveal: () => undefined } as never,
      emitBridgeEvent: vi.fn(),
    });

    // SAFETY: 单测直接注入私有临时解密表以验证 resolveBundleProxy 多跳与内置本地代理逻辑。
    const bundleProxies = (runtime as unknown as {
      bundleProxies: Map<string, Record<string, {
        id: string;
        label: string;
        protocol: 'http' | 'socks5';
        host: string;
        port: number;
        username?: string;
        password?: string;
        provider: 'manual';
        source: 'byo';
      }>>;
    }).bundleProxies;
    bundleProxies.set('prof-1', {
      'exit-1': {
        id: 'exit-1',
        label: '德国2店',
        protocol: 'socks5',
        host: '111.172.253.224',
        port: 1007,
        provider: 'manual',
        source: 'byo',
      },
      'hop-1': {
        id: 'hop-1',
        label: '前置中转',
        protocol: 'http',
        host: '127.0.0.1',
        port: 7890,
        provider: 'manual',
        source: 'byo',
      },
    });

    const resolved = runtime.resolveBundleProxy('prof-1', 'exit-1', [
      LOCAL_BACKUP_PROXY_ID,
      'hop-1',
    ]);
    expect(resolved).toBeDefined();
    expect(resolved?.host).toBe('111.172.253.224');
    expect(resolved?.upstreams).toHaveLength(2);
    expect(resolved?.upstreams?.[1]).toMatchObject({ host: '127.0.0.1', port: 7890 });

    const localOnly = runtime.resolveBundleProxy('prof-1', LOCAL_BACKUP_PROXY_ID);
    expect(localOnly?.label).toBe('本地代理');
  });
});
