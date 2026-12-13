import { hostname } from 'node:os';
import { ShadowEdgeError } from '@shadowedge/core';
import type {
  AuthForgotPasswordInput, AuthLoginInput, AuthMailRequestResult, AuthRegisterInput, AuthRegisterResult,
  AuthResendVerificationInput, AuthResetPasswordInput, AuthResetPasswordResult, AuthSessionInfo,
  AuthVerifyEmailInput, AuthVerifyEmailResult, AuthServerConfig, AuthServerHealth, ErrorCode, Platform,
} from '@shadowedge/core';
import type { SecureJsonStore } from './secure-store.js';

interface StoredAuth { session: AuthSessionInfo; accessToken: string; refreshToken: string }

// 公网隧道冷启动和跨网 TLS 握手可能超过 10 秒；后台同步会继续重试。
const REQUEST_TIMEOUT_MS = 20_000;
const LOGIN_RETRIES = 2;
const HEALTH_CHECK_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 800;

/**
 * 同步协议端点均为幂等操作（idempotencyKey 去重或乐观版本号保护），网络丢包时允许的额外尝试次数；
 * 组织管理等非幂等接口保持默认 0，禁止自动重试以免重复创建。
 */
export const SYNC_REQUEST_RETRIES = 2;

/**
 * 可注入的 HTTP 入口。主进程注入 Electron net.fetch 以跟随系统代理；
 * 单测等无 Electron 环境回退到全局 fetch。入参统一为字符串，规避两套 fetch 的 URL 入参差异。
 */
export type AuthFetch = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: AuthFetch = (input, init) => fetch(input, init);

export function normalizeAuthServerUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch (error) {
    throw new ShadowEdgeError('E_AUTH_INVALID_INPUT', '主机地址必须是完整 HTTP(S) URL，例如 http://192.168.1.10:8787', { cause: error });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash) {
    throw new ShadowEdgeError('E_AUTH_INVALID_INPUT', '主机地址仅允许不含路径、参数和凭据的 HTTP(S) URL');
  }
  return url.origin;
}

function storedServerConfig(value: unknown): AuthServerConfig {
  if (typeof value !== 'object' || value === null) throw new Error('主机配置格式无效');
  const config = value as Record<string, unknown>;
  if (typeof config.url !== 'string' || !['default', 'environment', 'custom'].includes(String(config.source))) {
    throw new Error('主机配置格式无效');
  }
  return { url: normalizeAuthServerUrl(config.url), source: config.source as AuthServerConfig['source'] };
}
type TokenResponse = StoredAuth;

function isSession(value: unknown): value is AuthSessionInfo {
  if (typeof value !== 'object' || value === null) return false;
  const session = value as Record<string, unknown>;
  return typeof session.deviceId === 'string' && typeof session.accessExpiresAt === 'string' &&
    typeof session.user === 'object' && session.user !== null && typeof session.workspace === 'object' && session.workspace !== null;
}
function storedAuth(value: unknown): StoredAuth {
  if (typeof value !== 'object' || value === null) throw new Error('登录存储格式无效');
  const auth = value as Record<string, unknown>;
  if (!isSession(auth.session) || typeof auth.accessToken !== 'string' || typeof auth.refreshToken !== 'string') throw new Error('登录存储格式无效');
  return { session: auth.session, accessToken: auth.accessToken, refreshToken: auth.refreshToken };
}
function tokenResponse(value: unknown): TokenResponse {
  const parsed = storedAuth(value);
  return parsed;
}
function platform(): Platform { return process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux' }

export class AuthClient {
  private baseUrl: string;
  private serverSource: AuthServerConfig['source'];
  private refreshPromise?: Promise<StoredAuth>;

  constructor(
    private readonly store: SecureJsonStore,
    private readonly deviceId: () => string,
    baseUrl?: string,
    private readonly retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    private readonly fetchImpl: AuthFetch = defaultFetch,
  ) {
    const saved = store.read('server', storedServerConfig);
    const environmentUrl = baseUrl ?? process.env.SHADOWEDGE_SERVER_URL;
    this.baseUrl = saved?.url ?? normalizeAuthServerUrl(environmentUrl ?? 'https://br.lankun.xyz');
    this.serverSource = saved?.source ?? (environmentUrl ? 'environment' : 'default');
  }

  getServerConfig(): AuthServerConfig { return { url: this.baseUrl, source: this.serverSource } }

  setServerConfig(input: { url: string }): AuthServerConfig {
    const url = normalizeAuthServerUrl(input.url);
    if (url !== this.baseUrl) {
      // 旧主机签发的令牌绝不能被转发到用户刚配置的另一台主机。
      this.store.delete('session');
    }
    this.baseUrl = url;
    this.serverSource = 'custom';
    this.store.write('server', this.getServerConfig());
    return this.getServerConfig();
  }

  async checkServer(): Promise<AuthServerHealth> {
    const health = await this.request<{ status?: unknown }>('/healthz', { retries: HEALTH_CHECK_RETRIES });
    if (health.status !== 'ok') {
      throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '目标地址不是可用的 ShadowEdge 主机', { retryable: true });
    }
    return { url: this.baseUrl, status: 'ok' };
  }

  getSession(): AuthSessionInfo | undefined { return this.read()?.session }
  getDeviceId(): string | undefined { return this.read()?.session.deviceId }

  async register(input: AuthRegisterInput): Promise<AuthRegisterResult> {
    return this.request<AuthRegisterResult>('/v1/auth/register', { method: 'POST', body: input });
  }
  async verifyEmail(input: AuthVerifyEmailInput): Promise<AuthVerifyEmailResult> {
    return this.request<AuthVerifyEmailResult>('/v1/auth/verify-email', { method: 'POST', body: input });
  }
  async resendVerification(input: AuthResendVerificationInput): Promise<AuthMailRequestResult> {
    return this.request<AuthMailRequestResult>('/v1/auth/resend-verification', { method: 'POST', body: input });
  }
  async forgotPassword(input: AuthForgotPasswordInput): Promise<AuthMailRequestResult> {
    return this.request<AuthMailRequestResult>('/v1/auth/password/forgot', { method: 'POST', body: input });
  }
  async resetPassword(input: AuthResetPasswordInput): Promise<AuthResetPasswordResult> {
    return this.request<AuthResetPasswordResult>('/v1/auth/password/reset', { method: 'POST', body: input });
  }

  async login(input: AuthLoginInput): Promise<AuthSessionInfo> {
    const result = await this.request<unknown>('/v1/auth/login', {
      method: 'POST', body: { ...input, device: { deviceId: this.deviceId(), name: hostname(), platform: platform() } },
      retries: LOGIN_RETRIES,
    });
    const tokens = tokenResponse(result);
    this.store.write('session', tokens);
    return tokens.session;
  }

  async logout(): Promise<void> {
    try { await this.authorized<void>('/v1/auth/logout', { method: 'POST' }); }
    catch { /* 离线退出只撤销本地凭据，不阻断本地功能。 */ }
    finally { this.store.delete('session'); }
  }

  async authorized<T>(path: string, options: { method?: string; body?: unknown; query?: Record<string, string>; retries?: number } = {}, retry = true): Promise<T> {
    let auth = this.read();
    if (!auth) throw new ShadowEdgeError('E_AUTH_REQUIRED', '请先登录账号');
    if (Date.parse(auth.session.accessExpiresAt) <= Date.now() + 15_000) auth = await this.refreshShared();
    try {
      return await this.request<T>(path, { ...options, accessToken: auth.accessToken });
    } catch (error) {
      if (retry && error instanceof ShadowEdgeError && (error.code === 'E_AUTH_SESSION_EXPIRED' || error.code === 'E_AUTH_REQUIRED')) {
        auth = await this.refreshShared();
        return this.request<T>(path, { ...options, accessToken: auth.accessToken });
      }
      throw error;
    }
  }

  /** 稳定版发布清单允许匿名读取；私有渠道仍必须走 authorized()。 */
  async publicRequest<T>(path: string, options: { query?: Record<string, string> } = {}): Promise<T> {
    return this.request<T>(path, options);
  }

  /** 多个 IPC 请求同时发现 access token 过期时，只能共享同一次轮换。 */
  private async refreshShared(): Promise<StoredAuth> {
    if (this.refreshPromise) return this.refreshPromise;
    const current = this.read();
    if (!current) throw new ShadowEdgeError('E_AUTH_REQUIRED', '请先登录账号');
    const promise = this.refresh(current.refreshToken);
    this.refreshPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.refreshPromise === promise) this.refreshPromise = undefined;
    }
  }

  private async refresh(refreshToken: string): Promise<StoredAuth> {
    try {
      const next = tokenResponse(await this.request<unknown>('/v1/auth/refresh', { method: 'POST', body: { refreshToken } }));
      const latest = this.read();
      // 另一个调用或用户重新登录可能已经写入新会话；不能用本次旧请求覆盖它。
      if (!latest) throw new ShadowEdgeError('E_AUTH_REQUIRED', '登录状态已退出，请重新登录');
      if (latest.refreshToken !== refreshToken) return latest;
      this.store.write('session', next);
      return next;
    } catch (error) {
      if (error instanceof ShadowEdgeError && (error.code === 'E_AUTH_SESSION_EXPIRED' || error.code === 'E_AUTH_REQUIRED')) {
        const latest = this.read();
        // 只有失败的仍是当前令牌时才清除；并发刷新成功后的新会话必须保留。
        if (latest?.refreshToken === refreshToken) this.store.delete('session');
      }
      throw error;
    }
  }
  private read(): StoredAuth | undefined { return this.store.read('session', storedAuth) }

  private async request<T>(path: string, options: {
    method?: string; body?: unknown; accessToken?: string; query?: Record<string, string>;
    retries?: number;
  }): Promise<T> {
    const retries = options.retries ?? 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.requestOnce<T>(path, options);
      } catch (error) {
        if (attempt >= retries || !isRetryableServiceError(error)) throw error;
        // 抖动区间 [50%,100%]，避免多设备、多请求的退避时刻对齐形成重试尖峰。
        const backoff = this.retryBaseDelayMs * 2 ** attempt;
        await new Promise<void>((resolve) => setTimeout(resolve, backoff * (0.5 + Math.random() * 0.5)));
      }
    }
  }

  private async requestOnce<T>(path: string, options: {
    method?: string; body?: unknown; accessToken?: string; query?: Record<string, string>;
  }): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: options.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.accessToken ? { authorization: `Bearer ${options.accessToken}` } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: controller.signal,
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (!response.ok) throw serverError(response.status, value);
      return value as T;
    } catch (error) {
      if (error instanceof ShadowEdgeError) throw error;
      throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '无法连接账号与同步服务；本地配置和离线功能不受影响', {
        retryable: true, cause: error,
      });
    } finally { clearTimeout(timer); }
  }
}

function isRetryableServiceError(error: unknown): boolean {
  return error instanceof ShadowEdgeError && error.code === 'E_AUTH_SERVICE_UNAVAILABLE' && error.retryable;
}

function serverError(status: number, value: unknown): ShadowEdgeError {
  if (typeof value === 'object' && value !== null) {
    const payload = value as Record<string, unknown>;
    if (typeof payload.code === 'string' && typeof payload.message === 'string') {
      return new ShadowEdgeError(payload.code as ErrorCode, payload.message, {
        retryable: payload.retryable === true,
        details: typeof payload.details === 'object' && payload.details !== null ? payload.details as Record<string, unknown> : undefined,
      });
    }
  }
  return new ShadowEdgeError(status === 401 ? 'E_AUTH_SESSION_EXPIRED' : 'E_AUTH_SERVICE_UNAVAILABLE', `账号服务请求失败（HTTP ${status}）`, { retryable: status >= 500 });
}
