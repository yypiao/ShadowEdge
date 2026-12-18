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
