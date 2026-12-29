import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isShadowEdgeError, ShadowEdgeError } from '@shadowedge/core';
import type {
  AccountAutofillResult,
  BrowserProfile,
  Logger,
  ProfileClearSiteDataInput,
  ProfileClearSiteDataResult,
  ProfileOpenUrlInput,
  ProfileOpenUrlResult,
  ProfileSiteDataType,
  RpaRun,
  RpaWorkflowInput,
  Uuid,
} from '@shadowedge/core';
import type { Handlers } from '../handlers.js';

const BRIDGE_VERSION = '1.0.0';
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_PROFILES_PER_RUN = 4;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const ALLOWED_NODE_KINDS = new Set([
  'navigate',
  'click',
  'type',
  'wait',
  'extract',
  'screenshot',
  'select',
  'check',
  'script',
  'upload',
  'download',
  'newTab',
  'switchTab',
  'closeTab',
  'condition',
  'loop',
  'http',
]);

type BridgeHandlers = Pick<
  Handlers,
  | 'profile:list'
  | 'profile:get'
  | 'profile:launch'
  | 'rpa:save'
  | 'rpa:run'
  | 'rpa:get'
  | 'rpa:listRuns'
  | 'rpa:cancel'
>;

export interface RpaBridgeAutofillInput {
  profileId: Uuid;
  accountId?: Uuid;
  submit?: boolean;
  targetOrigin?: string;
  allowedDomains?: string[];
  preFillClickSelectors?: string[];
  submitSelector?: string;
}

export interface RpaBridgeSafeProfile {
  id: Uuid;
  name: string;
  status: string;
  platformTag?: string;
  platformSiteId?: string;
  groupId?: Uuid;
  tags: string[];
  favorite: boolean;
  kernel: string;
  kernelVersion?: string;
  updatedAt: string;
}

export interface RpaBridgeLaunchResult {
  profileId: Uuid;
  alreadyRunning: boolean;
  source: 'cloud' | 'local';
}

export interface RpaBridgeServerOptions {
  enabled: boolean;
  handlers: BridgeHandlers;
  logger: Logger;
  appVersion: string;
  discoveryPath: string;
  port?: number;
  token?: string;
  listProfiles?: () => Promise<RpaBridgeSafeProfile[]>;
  launchProfile?: (input: {
    profileId: Uuid;
    ignoreProxyCheck?: boolean;
  }) => Promise<RpaBridgeLaunchResult>;
  clearSiteData?: (input: ProfileClearSiteDataInput) => Promise<ProfileClearSiteDataResult>;
  openUrl?: (input: ProfileOpenUrlInput) => Promise<ProfileOpenUrlResult>;
  focusProfile?: (profileId: Uuid) => Promise<void>;
  autofillProfile?: (
    input: RpaBridgeAutofillInput,
  ) => Promise<{ accountFound: boolean; result?: AccountAutofillResult }>;
}

export interface RpaBridgeInfo {
  bridgeVersion: string;
  appVersion: string;
  endpoint: string;
  tokenPath: string;
  startedAt: string;
}

interface CreateRunBody {
  workflow: RpaWorkflowInput;
  profileIds: string[];
  inputs?: Record<string, unknown>;
  launchIfIdle?: boolean;
}

interface DiscoveryFile {
  bridgeVersion: string;
  appVersion: string;
  endpoint: string;
  token: string;
  startedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackHost(host: string): boolean {
  const hostname = host
    .split(':')[0]
    ?.replace(/^\[|\]$/g, '')
    .toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function isLoopbackOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.host);
  } catch {
    return false;
  }
}

function safeProfile(profile: BrowserProfile) {
  return {
    id: profile.id,
    name: profile.name,
    status: profile.status,
    platformTag: profile.platformTag,
    platformSiteId: profile.platformSiteId,
    groupId: profile.groupId,
    tags: [...profile.tags],
    favorite: profile.favorite ?? false,
    kernel: profile.kernel,
    kernelVersion: profile.kernelVersion,
    updatedAt: profile.updatedAt,
  };
}

function statusForError(error: unknown): number {
  if (!isShadowEdgeError(error)) return 500;
  if (error.code.endsWith('_NOT_FOUND')) return 404;
  if (
    error.code === 'E_PROFILE_BUSY' ||
    error.code === 'E_PROFILE_LOCKED' ||
    error.code === 'E_LEASE_CONFLICT'
  ) {
    return 409;
  }
  if (
    error.code === 'E_PROXY_GEO_MISMATCH' ||
    error.code === 'E_FINGERPRINT_INCONSISTENT'
  ) {
    return 422;
  }
  if (error.code === 'E_PROXY_UNREACHABLE') return 502;
  if (error.code.startsWith('E_INVALID') || error.code.startsWith('E_RPA_INVALID')) return 400;
  if (error.code === 'E_PERMISSION_DENIED' || error.code === 'E_AUTH_REQUIRED') return 403;
  return 500;
}

export class RpaBridgeServer {
  private readonly enabled: boolean;
  private readonly handlers: BridgeHandlers;
  private readonly logger: Logger;
  private readonly appVersion: string;
  private readonly discoveryPath: string;
  private readonly port: number;
  private readonly token: string;
  private readonly listProfilesHandler?: RpaBridgeServerOptions['listProfiles'];
  private readonly launchProfileHandler?: RpaBridgeServerOptions['launchProfile'];
  private readonly clearSiteDataHandler?: RpaBridgeServerOptions['clearSiteData'];
  private readonly openUrlHandler?: RpaBridgeServerOptions['openUrl'];
  private readonly focusProfileHandler?: RpaBridgeServerOptions['focusProfile'];
  private readonly autofillProfileHandler?: RpaBridgeServerOptions['autofillProfile'];
  private server?: Server;
  private info?: RpaBridgeInfo;

  constructor(options: RpaBridgeServerOptions) {
    this.enabled = options.enabled;
    this.handlers = options.handlers;
    this.logger = options.logger.child({ component: 'rpa-bridge' });
    this.appVersion = options.appVersion;
    this.discoveryPath = options.discoveryPath;
    this.port = options.port ?? 0;
    this.token = options.token ?? randomBytes(32).toString('hex');
    this.listProfilesHandler = options.listProfiles;
    this.launchProfileHandler = options.launchProfile;
    this.clearSiteDataHandler = options.clearSiteData;
    this.openUrlHandler = options.openUrl;
    this.focusProfileHandler = options.focusProfile;
    this.autofillProfileHandler = options.autofillProfile;
  }

  async start(): Promise<RpaBridgeInfo | undefined> {
    if (!this.enabled) return undefined;
    if (this.server) return this.info;

    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.logger.error('RPA Bridge 请求处理失败', { error: String(error) });
        this.sendJson(response, 500, { error: { code: 'E_INTERNAL', message: '内部错误' } });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new ShadowEdgeError('E_INTERNAL', 'RPA Bridge 监听地址无效');
    }
    const endpoint = `http://127.0.0.1:${address.port}`;
    const startedAt = new Date().toISOString();
    const info: RpaBridgeInfo = {
      bridgeVersion: BRIDGE_VERSION,
      appVersion: this.appVersion,
      endpoint,
      tokenPath: this.discoveryPath,
      startedAt,
    };
    const discovery: DiscoveryFile = { ...info, token: this.token };
    mkdirSync(dirname(this.discoveryPath), { recursive: true, mode: 0o700 });
    writeFileSync(this.discoveryPath, `${JSON.stringify(discovery, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(this.discoveryPath, 0o600);

    this.server = server;
    this.info = info;
    this.logger.info('RPA Bridge 已启动', { endpoint, tokenPath: this.discoveryPath });
    return info;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.info = undefined;
    rmSync(this.discoveryPath, { force: true });
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const host = request.headers.host ?? '';
    if (!host || !isLoopbackHost(host)) {
      this.sendJson(response, 400, { error: { code: 'E_INVALID_INPUT', message: '非法 Host' } });
      return;
    }
    if (request.socket.remoteAddress && !this.isLoopbackSocket(request.socket.remoteAddress)) {
      this.sendJson(response, 403, {
        error: { code: 'E_PERMISSION_DENIED', message: '只允许本机访问' },
      });
      return;
    }
    const origin = request.headers.origin;
    if (origin && !isLoopbackOrigin(origin)) {
      this.sendJson(response, 403, {
        error: { code: 'E_PERMISSION_DENIED', message: '非法 Origin' },
      });
      return;
    }
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
      response.setHeader('Access-Control-Max-Age', '600');
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/healthz') {
      this.sendJson(response, 200, {
        ok: true,
        service: 'junjie-rpa-bridge',
        bridgeVersion: BRIDGE_VERSION,
        appVersion: this.appVersion,
      });
      return;
    }

    if (!url.pathname.startsWith('/v1/rpa/')) {
      this.sendJson(response, 404, { error: { code: 'E_INTERNAL', message: '接口不存在' } });
      return;
    }
    if (!this.authorized(request)) {
      this.sendJson(response, 401, {
        error: { code: 'E_AUTH_REQUIRED', message: '缺少或无效的 Bridge token' },
      });
      return;
    }

    try {
      await this.route(request, response, url);
    } catch (error) {
      const code = isShadowEdgeError(error) ? error.code : 'E_INTERNAL';
      const message = error instanceof Error ? error.message : '未知错误';
      this.logger.warn('RPA Bridge 调用失败', { code, message });
      this.sendJson(response, statusForError(error), { error: { code, message } });
    }
  }

  private async route(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (request.method === 'GET' && url.pathname === '/v1/rpa/profiles') {
      const profiles = this.listProfilesHandler
        ? await this.listProfilesHandler()
        : (await this.handlers['profile:list'](undefined)).map(safeProfile);
      this.sendJson(response, 200, { profiles });
      return;
    }

    const profileActionMatch = url.pathname.match(
      /^\/v1\/rpa\/profiles\/([^/]+)\/(launch|clear-site-data|open-url|focus|autofill)$/,
    );
    if (profileActionMatch) {
      if (request.method !== 'POST') {
        throw new ShadowEdgeError('E_INVALID_INPUT', '方法不允许');
      }
      const profileId = decodeURIComponent(profileActionMatch[1]!) as Uuid;
      const action = profileActionMatch[2]!;
      const body = await this.readJsonBody(request);
      if (!isRecord(body)) {
        throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '请求体必须是 JSON 对象');
      }
      if (action === 'launch') {
        const ignoreProxyCheck =
          typeof body.ignoreProxyCheck === 'boolean' ? body.ignoreProxyCheck : undefined;
        const result = await this.ensureProfileRunning(profileId, { ignoreProxyCheck });
        this.sendJson(response, 200, { ok: true, ...result });
        return;
      }
      if (action === 'clear-site-data') {
        if (!this.clearSiteDataHandler) {
          throw new ShadowEdgeError('E_INTERNAL', '当前 Bridge 未启用站点清理能力');
        }
        const cookieDomains = Array.isArray(body.cookieDomains)
          ? body.cookieDomains.map((v) => String(v))
          : undefined;
        const origins = Array.isArray(body.origins)
          ? body.origins.map((v) => String(v))
          : undefined;
        const allowedTypes = new Set<ProfileSiteDataType>([
          'cookies',
          'storage',
          'serviceWorkers',
          'cache',
        ]);
        const types = Array.isArray(body.types)
          ? body.types
              .map((v) => String(v))
              .filter((v): v is ProfileSiteDataType => allowedTypes.has(v as ProfileSiteDataType))
          : undefined;
        const result = await this.clearSiteDataHandler({
          profileId,
          cookieDomains,
          origins,
          types,
        });
        this.sendJson(response, 200, result);
        return;
      }
      if (action === 'open-url') {
        if (!this.openUrlHandler) {
          throw new ShadowEdgeError('E_INTERNAL', '当前 Bridge 未启用打开网址能力');
        }
        const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
        if (!targetUrl) {
          throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '缺少 url');
        }
        const result = await this.openUrlHandler({
          profileId,
          url: targetUrl,
          focus: typeof body.focus === 'boolean' ? body.focus : true,
          reuseOrigin: typeof body.reuseOrigin === 'boolean' ? body.reuseOrigin : false,
        });
        this.sendJson(response, 200, result);
        return;
      }
      if (action === 'focus') {
        if (!this.focusProfileHandler) {
          throw new ShadowEdgeError('E_INTERNAL', '当前 Bridge 未启用窗口聚焦能力');
        }
        await this.focusProfileHandler(profileId);
        this.sendJson(response, 200, { ok: true, profileId });
        return;
      }
      if (action === 'autofill') {
        if (!this.autofillProfileHandler) {
          throw new ShadowEdgeError('E_INTERNAL', '当前 Bridge 未启用自动填充能力');
        }
        const allowedDomains = Array.isArray(body.allowedDomains)
          ? body.allowedDomains.map((v) => String(v))
          : undefined;
        const preFillClickSelectors = Array.isArray(body.preFillClickSelectors)
          ? body.preFillClickSelectors.map((v) => String(v))
          : undefined;
        const outcome = await this.autofillProfileHandler({
          profileId,
          accountId: typeof body.accountId === 'string' ? (body.accountId as Uuid) : undefined,
          submit: typeof body.submit === 'boolean' ? body.submit : false,
          targetOrigin: typeof body.targetOrigin === 'string' ? body.targetOrigin : undefined,
          allowedDomains,
          preFillClickSelectors,
          submitSelector: typeof body.submitSelector === 'string' ? body.submitSelector : undefined,
        });
        this.sendJson(response, 200, outcome);
        return;
      }
    }

    if (request.method === 'POST' && url.pathname === '/v1/rpa/runs') {
      const body = await this.readJsonBody(request);
      const input = this.parseCreateRunBody(body);
      this.assertWorkflowAllowed(input.workflow);
      for (const profileId of input.profileIds) {
        if (input.launchIfIdle) {
          await this.ensureProfileRunning(profileId as Uuid);
        }
      }
      const workflow = await this.handlers['rpa:save']({
        id: input.workflow.id,
        name: input.workflow.name,
        graph: input.workflow.graph,
        inputsSchema: input.workflow.inputsSchema,
      });
      const runs = await this.handlers['rpa:run']({
        workflowId: workflow.id,
        profileIds: input.profileIds,
        inputs: input.inputs,
      });
      this.sendJson(response, 202, { workflow, runs });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/v1/rpa/runs') {
      const rawLimit = Number(url.searchParams.get('limit') ?? '50');
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(Math.trunc(rawLimit), 200))
        : 50;
      const runs = await this.handlers['rpa:listRuns']({ limit });
      this.sendJson(response, 200, { runs });
      return;
    }

    const runMatch = url.pathname.match(/^\/v1\/rpa\/runs\/([^/]+)(\/cancel)?$/);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]!);
      const isCancel = runMatch[2] === '/cancel';
      if (isCancel) {
        if (request.method !== 'POST') throw new ShadowEdgeError('E_INVALID_INPUT', '方法不允许');
        await this.handlers['rpa:cancel'](runId);
        this.sendJson(response, 200, { ok: true, runId });
        return;
      }
      if (request.method !== 'GET') throw new ShadowEdgeError('E_INVALID_INPUT', '方法不允许');
      const run: RpaRun = await this.handlers['rpa:get'](runId);
      this.sendJson(response, 200, { run });
      return;
    }

    this.sendJson(response, 404, { error: { code: 'E_INTERNAL', message: '接口不存在' } });
  }

  private async ensureProfileRunning(
    profileId: Uuid,
    options: { ignoreProxyCheck?: boolean } = {},
  ): Promise<RpaBridgeLaunchResult> {
    if (this.launchProfileHandler) {
      return this.launchProfileHandler({
        profileId,
        ignoreProxyCheck: options.ignoreProxyCheck,
      });
    }
    const profile = await this.handlers['profile:get'](profileId);
    if (profile.status === 'idle' || profile.status === 'error') {
      await this.handlers['profile:launch']({
        profileId,
        ignoreProxyCheck: options.ignoreProxyCheck,
      });
      return { profileId, alreadyRunning: false, source: 'local' };
    }
    return { profileId, alreadyRunning: true, source: 'local' };
  }

  private parseCreateRunBody(body: unknown): CreateRunBody {
    if (!isRecord(body)) {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '请求体必须是 JSON 对象');
    }
    const workflow = body.workflow;
    if (!isRecord(workflow) || typeof workflow.name !== 'string' || !workflow.name.trim()) {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '缺少 workflow.name');
    }
    if (!isRecord(workflow.graph) || typeof workflow.graph.entry !== 'string') {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '缺少 workflow.graph');
    }
    if (!Array.isArray(body.profileIds) || body.profileIds.length === 0) {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', '缺少 profileIds');
    }
    if (body.profileIds.length > MAX_PROFILES_PER_RUN) {
      throw new ShadowEdgeError(
        'E_RPA_INVALID_INPUT',
        `单次最多选择 ${MAX_PROFILES_PER_RUN} 个环境`,
      );
    }
    const profileIds = body.profileIds.map((item) => String(item).trim()).filter(Boolean);
    if (profileIds.length !== body.profileIds.length) {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', 'profileIds 包含空值');
    }
    if (body.inputs !== undefined && !isRecord(body.inputs)) {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', 'inputs 必须是对象');
    }
    if (body.launchIfIdle !== undefined && typeof body.launchIfIdle !== 'boolean') {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', 'launchIfIdle 必须是布尔值');
    }
    return {
      workflow: workflow as unknown as RpaWorkflowInput,
      profileIds,
      inputs: body.inputs as Record<string, unknown> | undefined,
      launchIfIdle: body.launchIfIdle as boolean | undefined,
    };
  }

  private assertWorkflowAllowed(workflow: RpaWorkflowInput): void {
    const timeoutMs = workflow.graph.timeoutMs ?? 300_000;
    if (timeoutMs > MAX_TIMEOUT_MS) {
      throw new ShadowEdgeError('E_RPA_INVALID_INPUT', 'Bridge 工作流超时不能超过 30 分钟');
    }
    for (const node of Object.values(workflow.graph.nodes)) {
      if (!ALLOWED_NODE_KINDS.has(node.kind)) {
        throw new ShadowEdgeError(
          'E_RPA_INVALID_INPUT',
          `Bridge 不支持的 RPA 节点类型: ${node.kind}`,
        );
      }
    }
  }

  private authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return false;
    const provided = Buffer.from(header.slice('Bearer '.length).trim());
    const expected = Buffer.from(this.token);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  private isLoopbackSocket(remoteAddress: string): boolean {
    return (
      remoteAddress === '127.0.0.1' ||
      remoteAddress === '::1' ||
      remoteAddress === '::ffff:127.0.0.1'
    );
  }

  private readJsonBody(request: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new ShadowEdgeError('E_RPA_INVALID_INPUT', '请求体超过 5MB'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch {
          reject(new ShadowEdgeError('E_RPA_INVALID_INPUT', 'JSON 格式无效'));
        }
      });
      request.on('error', reject);
    });
  }

  private sendJson(response: ServerResponse, status: number, payload: unknown): void {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(`${JSON.stringify(payload)}\n`);
  }
}
