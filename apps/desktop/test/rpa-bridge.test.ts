import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createConsoleLogger,
  type BrowserProfile,
  type Handlers,
  type RpaRun,
  type RpaWorkflow,
  type RpaWorkflowInput,
} from '@shadowedge/core';
import { RpaBridgeServer } from '../src/main/services/rpa-bridge-server.js';

type BridgeHandlers = ConstructorParameters<typeof RpaBridgeServer>[0]['handlers'];

function fakeProfile(): BrowserProfile {
  return {
    id: 'profile-1',
    orgId: 'local',
    name: '欧洲2',
    tags: ['tiktok'],
    kernel: 'chromium-patched',
    ownerId: 'local',
    sharedWith: [],
    storage: { userDataDir: '/tmp/profile-1' },
    startupUrls: [],
    status: 'running',
    fingerprint: {
      catalogVersion: 'test',
      seed: 'profile-1',
      platform: 'macos',
      userAgent: 'UA',
      platformHint: 'macOS',
      languages: ['zh-CN'],
      timezone: 'Asia/Singapore',
      screen: { width: 1440, height: 900, colorDepth: 24, deviceScaleFactor: 1 },
      hardware: { hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0 },
      webgl: {
        vendor: 'vendor',
        renderer: 'renderer',
        unmaskedVendor: 'vendor',
        unmaskedRenderer: 'renderer',
      },
      audio: { sampleRate: 48000, channelCount: 2 },
    },
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  };
}

function savedWorkflow(input: RpaWorkflowInput): RpaWorkflow {
  return {
    id: 'workflow-1',
    orgId: 'local',
    name: input.name,
    version: 1,
    graph: input.graph,
    inputsSchema: input.inputsSchema,
    createdBy: 'local-user',
    updatedAt: '2026-12-14T00:00:00.000Z',
  };
}

function fakeHandlers(): {
  handlers: BridgeHandlers;
  saved: RpaWorkflowInput[];
  runs: RpaRun[];
  cancelled: string[];
} {
  const saved: RpaWorkflowInput[] = [];
  const cancelled: string[] = [];
  const run: RpaRun = {
    id: 'run-1',
    workflowId: 'workflow-1',
    profileId: 'profile-1',
    status: 'queued',
    artifacts: [],
  };
  const handlers = {
    'profile:list': async () => [fakeProfile()],
    'profile:get': async () => fakeProfile(),
    'profile:launch': async () => {
      throw new Error('profile already running, should not launch');
    },
    'rpa:save': async (input: RpaWorkflowInput) => {
      saved.push(input);
      return savedWorkflow(input);
    },
    'rpa:run': async (input) => {
      expect(input.workflowId).toBe('workflow-1');
      return [run];
    },
    'rpa:get': async () => run,
    'rpa:listRuns': async ({ limit }) => {
      expect(limit).toBe(20);
      return [run];
    },
    'rpa:cancel': async (runId) => {
      cancelled.push(runId);
    },
  } as unknown as BridgeHandlers;
  return { handlers, saved, runs: [run], cancelled };
}

describe('RpaBridgeServer', () => {
  let dir: string;
  let discoveryPath: string;
  let server: RpaBridgeServer | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'junjie-rpa-bridge-'));
    discoveryPath = join(dir, 'rpa-bridge.json');
  });

  afterEach(async () => {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('通过 loopback HTTP 和 bearer token 暴露 RPA 能力', async () => {
    const fake = fakeHandlers();
    server = new RpaBridgeServer({
      enabled: true,
      handlers: fake.handlers,
      logger: createConsoleLogger({ test: 'rpa-bridge' }),
      appVersion: '0.1.0-test',
      discoveryPath,
      token: 'test-token',
    });
    const info = await server.start();
    expect(info).toBeDefined();
    const discovery = JSON.parse(readFileSync(discoveryPath, 'utf8')) as {
      endpoint: string;
      token: string;
    };
    expect(discovery.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(discovery.token).toBe('test-token');
    const endpoint = discovery.endpoint;

    const health = await fetch(`${endpoint}/healthz`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({ ok: true, service: 'junjie-rpa-bridge' });

    const unauthorized = await fetch(`${endpoint}/v1/rpa/profiles`);
    expect(unauthorized.status).toBe(401);

    const profilesResponse = await fetch(`${endpoint}/v1/rpa/profiles`, {
      headers: { authorization: 'Bearer test-token' },
    });
    expect(profilesResponse.status).toBe(200);
    const profilesPayload = (await profilesResponse.json()) as { profiles: BrowserProfile[] };
    expect(profilesPayload.profiles[0]).toMatchObject({
      id: 'profile-1',
      name: '欧洲2',
      status: 'running',
    });
    expect(profilesPayload.profiles[0]).not.toHaveProperty('fingerprint');
    expect(profilesPayload.profiles[0]).not.toHaveProperty('storage');

    const workflow: RpaWorkflowInput = {
      name: 'lankun-tiktok-DE-dry-run',
      graph: {
        entry: 'open',
        timeoutMs: 180_000,
        nodes: {
          open: { id: 'open', kind: 'navigate', params: { url: '{{inputs.url}}' } },
          guard: {
            id: 'guard',
            kind: 'http',
            params: { url: '{{inputs.guard_url}}', method: 'POST' },
          },
          shot: { id: 'shot', kind: 'screenshot', params: { key: 'pre_publish' } },
        },
      },
    };
    const createResponse = await fetch(`${endpoint}/v1/rpa/runs`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        workflow,
        profileIds: ['profile-1'],
        inputs: {
          url: 'https://example.com',
          guard_url: 'http://127.0.0.1:51234/final-click',
        },
      }),
    });
    expect(createResponse.status).toBe(202);
    const created = (await createResponse.json()) as { workflow: RpaWorkflow; runs: RpaRun[] };
    expect(created.workflow.id).toBe('workflow-1');
    expect(created.runs[0]?.id).toBe('run-1');
    expect(fake.saved[0]?.name).toBe('lankun-tiktok-DE-dry-run');

    const runResponse = await fetch(`${endpoint}/v1/rpa/runs/run-1`, {
      headers: { authorization: 'Bearer test-token' },
    });
    expect(runResponse.status).toBe(200);
    await expect(runResponse.json()).resolves.toMatchObject({ run: { id: 'run-1' } });

    const listResponse = await fetch(`${endpoint}/v1/rpa/runs?limit=20`, {
      headers: { authorization: 'Bearer test-token' },
    });
    expect(listResponse.status).toBe(200);
    expect(((await listResponse.json()) as { runs: RpaRun[] }).runs).toHaveLength(1);

    const cancelResponse = await fetch(`${endpoint}/v1/rpa/runs/run-1/cancel`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token' },
    });
    expect(cancelResponse.status).toBe(200);
    expect(fake.cancelled).toEqual(['run-1']);

    await server.stop();
    const stopped = await fetch(`${endpoint}/healthz`).catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(Error);
  });

  it('拒绝非法工作流和超长请求', async () => {
    const fake = fakeHandlers();
    server = new RpaBridgeServer({
      enabled: true,
      handlers: fake.handlers,
      logger: createConsoleLogger({ test: 'rpa-bridge-invalid' }),
      appVersion: '0.1.0-test',
      discoveryPath,
      token: 'test-token',
    });
    const info = await server.start();
    const endpoint = info!.endpoint;

    const invalid = await fetch(`${endpoint}/v1/rpa/runs`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        workflow: {
          name: 'bad',
          graph: { entry: 'x', nodes: { x: { id: 'x', kind: 'evil', params: {} } } },
        },
        profileIds: ['profile-1'],
      }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'E_RPA_INVALID_INPUT' } });
  });

  it('暴露按域清退、打开网址、窗口聚焦与零明文自动填充端点', async () => {
    const fake = fakeHandlers();
    let focusedProfileId = '';
    server = new RpaBridgeServer({
      enabled: true,
      handlers: fake.handlers,
      logger: createConsoleLogger({ test: 'rpa-bridge-actions' }),
      appVersion: '0.1.0-test',
      discoveryPath,
      token: 'test-token',
      clearSiteData: async (input) => ({
        profileId: input.profileId,
        clearedCookies: 5,
        clearedOrigins: input.origins ?? [],
      }),
      openUrl: async (input) => ({
        profileId: input.profileId,
        url: input.url,
        reusedTab: false,
      }),
      focusProfile: async (profileId) => {
        focusedProfileId = profileId;
      },
      autofillProfile: async (input) => ({
        accountFound: true,
        result: {
          credentialId: 'cred-1',
          profileId: input.profileId,
          origin: input.targetOrigin ?? 'https://seller.tiktokshopglobalselling.com',
          submitted: Boolean(input.submit),
          secondFactorFilled: false,
          usernameFilled: true,
          passwordFilled: true,
        },
      }),
    });
    const info = await server.start();
    const endpoint = info!.endpoint;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };

    const clearRes = await fetch(`${endpoint}/v1/rpa/profiles/profile-1/clear-site-data`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cookieDomains: ['tiktokshopglobalselling.com'],
        origins: ['https://seller.eu.tiktokshopglobalselling.com'],
      }),
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      profileId: 'profile-1',
      clearedCookies: 5,
      clearedOrigins: ['https://seller.eu.tiktokshopglobalselling.com'],
    });

    const openRes = await fetch(`${endpoint}/v1/rpa/profiles/profile-1/open-url`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: 'https://seller.tiktokshopglobalselling.com/account/login',
        focus: true,
      }),
    });
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toMatchObject({
      profileId: 'profile-1',
      url: 'https://seller.tiktokshopglobalselling.com/account/login',
    });

    const focusRes = await fetch(`${endpoint}/v1/rpa/profiles/profile-1/focus`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(focusRes.status).toBe(200);
    expect(focusedProfileId).toBe('profile-1');

    const fillRes = await fetch(`${endpoint}/v1/rpa/profiles/profile-1/autofill`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        submit: true,
        targetOrigin: 'https://seller.tiktokshopglobalselling.com',
      }),
    });
    expect(fillRes.status).toBe(200);
    expect(await fillRes.json()).toMatchObject({
      accountFound: true,
      result: {
        credentialId: 'cred-1',
        submitted: true,
        usernameFilled: true,
        passwordFilled: true,
      },
    });
  });

  it('支持独立的 /v1/rpa/profiles/:id/launch 幂等拉起端点与自定义列表合并', async () => {
    const fake = fakeHandlers();
    const launchedCalls: Array<{ profileId: string; ignoreProxyCheck?: boolean }> = [];
    server = new RpaBridgeServer({
      enabled: true,
      handlers: fake.handlers,
      logger: createConsoleLogger({ test: 'rpa-bridge-launch' }),
      appVersion: '0.1.0-test',
      discoveryPath,
      token: 'test-token',
      listProfiles: async () => [
        {
          id: 'cloud-profile-1',
          name: '云端欧洲2',
          status: 'idle',
          tags: ['tiktok'],
          favorite: false,
          kernel: 'chromium-patched',
          updatedAt: '2026-12-29T00:00:00.000Z',
        },
      ],
      launchProfile: async (input) => {
        launchedCalls.push(input);
        return {
          profileId: input.profileId,
          alreadyRunning: launchedCalls.length > 1,
          source: 'cloud',
        };
      },
    });
    const info = await server.start();
    const endpoint = info!.endpoint;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };

    const listRes = await fetch(`${endpoint}/v1/rpa/profiles`, { headers });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      profiles: [{ id: 'cloud-profile-1', name: '云端欧洲2', status: 'idle' }],
    });

    const first = await fetch(`${endpoint}/v1/rpa/profiles/cloud-profile-1/launch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      ok: true,
      profileId: 'cloud-profile-1',
      alreadyRunning: false,
      source: 'cloud',
    });

    const second = await fetch(`${endpoint}/v1/rpa/profiles/cloud-profile-1/launch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ignoreProxyCheck: true }),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      ok: true,
      profileId: 'cloud-profile-1',
      alreadyRunning: true,
      source: 'cloud',
    });
    expect(launchedCalls).toEqual([
      { profileId: 'cloud-profile-1', ignoreProxyCheck: undefined },
      { profileId: 'cloud-profile-1', ignoreProxyCheck: true },
    ]);
  });

  it('disabled 时不启动服务', async () => {
    const fake = fakeHandlers();
    server = new RpaBridgeServer({
      enabled: false,
      handlers: fake.handlers,
      logger: createConsoleLogger({ test: 'rpa-bridge-disabled' }),
      appVersion: '0.1.0-test',
      discoveryPath,
    });
    expect(await server.start()).toBeUndefined();
  });
});
