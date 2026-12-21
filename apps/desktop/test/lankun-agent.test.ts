import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@shadowedge/core';
import { LankunAgentService } from '../src/main/services/lankun-agent/agent-service.js';
import { DeviceApiClient } from '../src/main/services/lankun-agent/api-client.js';
import { AgentConfigStore } from '../src/main/services/lankun-agent/config.js';
import { ExecutionRunner } from '../src/main/services/lankun-agent/execution.js';
import { FinalClickGuard } from '../src/main/services/lankun-agent/final-click-guard.js';
import { ExecutionWal } from '../src/main/services/lankun-agent/wal.js';
import {
  interpretRun,
  prepareGenerationWorkflow,
  prepareWorkflow,
} from '../src/main/services/lankun-agent/workflow.js';
import { parseCommand, type LankunCommand, type LankunRunView } from '../src/main/services/lankun-agent/protocol.js';
import { SecureJsonStore } from '../src/main/services/secure-store.js';

const logger: Logger = {
  child: () => logger,
  log: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const graph = {
  entry: 'n1',
  nodes: { n1: { id: 'n1', kind: 'wait', params: {} } },
};

function workflowHash(): string {
  const canonical = '{"adapter_id":"adapter","adapter_version":"1.0.0","graph":' +
    '{"entry":"n1","nodes":{"n1":{"id":"n1","kind":"wait","params":{}}}}}';
  return createHash('sha256').update(canonical).digest('hex');
}

function makeCommand(overrides: Record<string, unknown> = {}): LankunCommand {
  return {
    executionId: 'exec-1',
    bridgeRunId: '',
    operationType: 'publish',
    generationJobId: '',
    generation: {
      region: '',
      tiktokProductId: '',
      prompt: '',
      images: [],
      externalGenerationTaskId: '',
    },
    workflowSha256: '',
    submissionIntentAt: '',
    job: { job_id: 'job-1', region: 'DE', shop_id: 'shop-1' },
    browserProfile: { instance_name: '欧洲2' },
    asset: { downloadUrl: '/api/tiktok/device/v1/executions/exec-1/asset', sha256: '', fileSize: 0 },
    workflow: {
      source: 'cloud_compiled',
      name: 'tiktok',
      adapter_id: 'adapter',
      adapter_version: '1.0.0',
      workflow_sha256: workflowHash(),
      graph,
      inputs: {},
      ...overrides,
    },
    executionPlan: {
      adapter_id: 'adapter',
      adapter_version: '1.0.0',
      junjie_instance: '欧洲2',
      dry_run: false,
      targets: [{ region: 'DE', product_id: 'product-1', selected: true }],
      translation: { enabled: false },
    },
  };
}

function rawCommand(command: LankunCommand): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    execution_id: command.executionId,
    bridge_run_id: command.bridgeRunId,
    job: command.job,
    browser_profile: command.browserProfile,
    asset: {
      download_url: command.asset.downloadUrl,
      sha256: command.asset.sha256,
      file_size: command.asset.fileSize,
    },
    workflow: command.workflow,
    execution_plan: command.executionPlan,
  };
  if (command.operationType !== 'publish') {
    raw.operation_type = command.operationType;
    raw.generation_job_id = command.generationJobId;
    raw.workflow_sha256 = command.workflowSha256;
    raw.generation = {
      region: command.generation.region,
      tiktok_product_id: command.generation.tiktokProductId,
      prompt: command.generation.prompt,
      external_generation_task_id: command.generation.externalGenerationTaskId,
      images: command.generation.images.map((image) => ({
        asset_id: image.assetId,
        file_name: image.fileName,
        download_url: image.downloadUrl,
        sha256: image.sha256,
      })),
    };
  }
  return raw;
}

function makeGenerationCommand(
  operationType: 'generation_submit' | 'generation_check' | 'generation_download',
): LankunCommand {
  const command = makeCommand();
  command.operationType = operationType;
  command.generationJobId = 'generation-job-1';
  command.generation = {
    region: 'GB',
    tiktokProductId: 'product-1',
    prompt: 'Make a video',
    externalGenerationTaskId: 'external-task-1',
    images: [{
      assetId: 'asset-1',
      fileName: 'product.jpg',
      downloadUrl: '/api/tiktok/device/v1/executions/exec-1/generation-images/0',
      sha256: '',
    }],
  };
  return command;
}

function succeededRun(publish: Record<string, unknown>): LankunRunView {
  return {
    id: 'run-1',
    status: 'succeeded',
    outputs: {
      page_after_upload: '',
      pre_publish_body: '',
      publish_result: JSON.stringify(publish),
    },
    artifacts: [{ kind: 'screenshot', uri: '/tmp/pre_publish.png' }],
  };
}

describe('Lankun workflow snapshot and result safety', () => {
  it('宽松解析 generation 字段，并支持顶层 workflow_sha256', () => {
    expect(parseCommand(rawCommand(makeCommand())).operationType).toBe('publish');

    const command = makeGenerationCommand('generation_submit');
    const raw = rawCommand(command);
    raw.workflow_sha256 = workflowHash();
    delete (raw.workflow as Record<string, unknown>).workflow_sha256;
    const parsed = parseCommand(raw);

    expect(parsed).toMatchObject({
      operationType: 'generation_submit',
      generationJobId: 'generation-job-1',
      workflowSha256: workflowHash(),
      generation: {
        region: 'GB',
        tiktokProductId: 'product-1',
        prompt: 'Make a video',
        externalGenerationTaskId: 'external-task-1',
      },
    });
    expect(parsed.generation.images[0]).toMatchObject({
      assetId: 'asset-1',
      fileName: 'product.jpg',
      sha256: '',
    });
    const prepared = prepareGenerationWorkflow(parsed, ['/tmp/image-0.jpg']);
    expect(prepared.inputs).toMatchObject({
      image_paths: ['/tmp/image-0.jpg'],
      image_path_0: '/tmp/image-0.jpg',
      prompt: 'Make a video',
    });
  });

  it('接受哈希一致的云端 workflow，并填入本机视频与许可参数', () => {
    const prepared = prepareWorkflow(makeCommand(), '/tmp/source.mp4');
    expect(prepared.inputs.video_path).toBe('/tmp/source.mp4');
    expect(prepared.graph.entry).toBe('n1');
  });

  it('拒绝被篡改的 workflow，且不会启动浏览器流程', () => {
    const command = makeCommand();
    command.workflow.graph = {
      entry: 'n1',
      nodes: { n1: { id: 'n1', kind: 'click', params: {} } },
    };
    expect(() => prepareWorkflow(command, '/tmp/source.mp4')).toThrow(/哈希校验失败/);
  });

  it('只有明确 posted=true 才报告发布成功', () => {
    const result = interpretRun(
      succeededRun({ posted: true, clicked: true }),
      makeCommand().executionPlan,
      'run-1',
    );
    expect(result.published).toBe(true);
  });

  it('已点击但结果不确定时禁止自动重发', () => {
    expect(() => interpretRun(
      succeededRun({ posted: false, clicked: true, uncertain: true }),
      makeCommand().executionPlan,
      'run-1',
    )).toThrow(/禁止直接重发/);
  });
});

describe('Lankun device API', () => {
  it('配对时不携带旧 Token，并解析设备凭据', async () => {
    let authorization: string | null = 'unset';
    const result = await DeviceApiClient.enroll(
      'http://127.0.0.1:5100/',
      'enrollment-code',
      'Test Mac',
      async (_input, init) => {
        authorization = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({
          device_id: 'device-1',
          device_token: 'ldev_secret',
          workspace_id: 'ws-1',
        }), { status: 200 });
      },
    );
    expect(result.deviceToken).toBe('ldev_secret');
    expect(authorization).toBeNull();
  });

  it('下载视频后校验 SHA256，不匹配时保留不了正式文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lankun-api-'));
    try {
      const client = new DeviceApiClient({
        apiBase: 'http://127.0.0.1:5100',
        deviceToken: 'ldev_secret',
        fetchImpl: async () => new Response(Buffer.from('tampered')),
      });
      const destination = join(dir, 'source.mp4');
      await expect(client.downloadAsset(
        '/api/tiktok/device/v1/executions/exec-1/asset',
        destination,
        8,
        'a'.repeat(64),
      )).rejects.toThrow(/SHA256/);
      await expect(import('node:fs').then((fs) => fs.existsSync(destination))).resolves.toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('拒绝把设备 Token 发送到非设备接口路径', async () => {
    const client = new DeviceApiClient({
      apiBase: 'http://127.0.0.1:5100',
      deviceToken: 'ldev_secret',
      fetchImpl: async () => new Response('should-not-call'),
    });
    await expect(client.downloadAsset('/api/other', '/tmp/x', 0, ''))
      .rejects.toThrow(/不属于设备执行接口/);
  });
});

describe('Lankun agent lifecycle', () => {
  let dir: string;
  let previousInsecure: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lankun-agent-'));
    previousInsecure = process.env.SHADOWEDGE_INSECURE_SECRET_STORE;
    process.env.SHADOWEDGE_INSECURE_SECRET_STORE = '1';
  });

  afterEach(() => {
    if (previousInsecure === undefined) delete process.env.SHADOWEDGE_INSECURE_SECRET_STORE;
    else process.env.SHADOWEDGE_INSECURE_SECRET_STORE = previousInsecure;
    rmSync(dir, { recursive: true, force: true });
  });

  it('默认关闭，开启但未配对时不会启动领取循环', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('disabled agent must not call cloud');
    });
    const agent = new LankunAgentService({
      dataDir: dir,
      tokenStore: new SecureJsonStore(dir, 'lankun-agent'),
      logger,
      emitStatus: () => undefined,
      runtime: {
        listProfiles: async () => [],
        startWorkflow: async () => { throw new Error('must not run'); },
        getRun: async () => undefined,
      },
      fetchImpl,
    });
    expect(agent.getStatus()).toMatchObject({ enabled: false, paired: false, phase: 'disabled' });
    await agent.setEnabled(true);
    expect(agent.getStatus()).toMatchObject({ enabled: true, paired: false, phase: 'unpaired' });
    expect(fetchImpl).not.toHaveBeenCalled();
    agent.stop();
  });

  it('配对后保存 Token，公开状态不包含明文，并可停止', async () => {
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/enroll')) {
        return new Response(JSON.stringify({
          device_id: 'device-1', device_token: 'ldev_secret', workspace_id: 'ws-1',
        }), { status: 200 });
      }
      if (url.endsWith('/heartbeat')) {
        return new Response(JSON.stringify({ accepting_jobs: true }), { status: 200 });
      }
      if (url.endsWith('/claim')) return new Response(null, { status: 204 });
      return new Response('not found', { status: 404 });
    };
    const agent = new LankunAgentService({
      dataDir: dir,
      tokenStore: new SecureJsonStore(dir, 'lankun-agent'),
      logger,
      emitStatus: () => undefined,
      runtime: {
        listProfiles: async () => [],
        startWorkflow: async () => { throw new Error('must not run'); },
        getRun: async () => undefined,
      },
      fetchImpl,
    });
    await agent.setEnabled(true);
    const status = await agent.enroll({ apiBase: 'http://127.0.0.1:5100', code: 'pairing-code' });
    expect(status.paired).toBe(true);
    expect(JSON.stringify(status)).not.toContain('ldev_secret');
    await vi.waitFor(() => expect(agent.getStatus().lastHeartbeatAt).toBeDefined());
    agent.stop();
  });

  it('清除配对时若 claim 尚在途中，不会启动新浏览器流程，并安全归还任务', async () => {
    let notifyClaim: (() => void) | undefined;
    const claimStarted = new Promise<void>((resolve) => { notifyClaim = resolve; });
    let releaseClaim: ((response: Response) => void) | undefined;
    const claimResponse = new Promise<Response>((resolve) => { releaseClaim = resolve; });
    let startCalls = 0;
    let completeBody: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/enroll')) {
        return new Response(JSON.stringify({
          device_id: 'device-1', device_token: 'ldev_secret', workspace_id: 'ws-1',
        }), { status: 200 });
      }
      if (url.endsWith('/heartbeat')) {
        return new Response(JSON.stringify({ accepting_jobs: true }), { status: 200 });
      }
      if (url.endsWith('/claim')) {
        notifyClaim?.();
        return claimResponse;
      }
      if (url.endsWith('/complete')) {
        completeBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    const agent = new LankunAgentService({
      dataDir: dir,
      tokenStore: new SecureJsonStore(dir, 'lankun-agent'),
      logger,
      emitStatus: () => undefined,
      runtime: {
        listProfiles: async () => [],
        startWorkflow: async () => { startCalls += 1; throw new Error('must not run'); },
        getRun: async () => undefined,
      },
      fetchImpl,
    });
    await agent.setEnabled(true);
    await agent.enroll({ apiBase: 'http://127.0.0.1:5100', code: 'pairing-code' });
    await claimStarted;

    const unbinding = agent.unbind();
    releaseClaim?.(new Response(JSON.stringify(rawCommand(makeCommand())), { status: 200 }));
    const status = await unbinding;

    expect(startCalls).toBe(0);
    expect(completeBody).toMatchObject({ outcome: 'retry', step: 'retry_wait' });
    expect(status).toMatchObject({ enabled: false, paired: false, phase: 'disabled' });
  });
});

describe('Lankun recovery safety', () => {
  it('已授权启动但丢失 run id 时上报结果未知，绝不创建第二个 run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lankun-recovery-'));
    try {
      const wal = ExecutionWal.create(dir, 'exec-1');
      wal.update({ bridgeStartAuthorized: true });
      let completeBody: Record<string, unknown> = {};
      const client = new DeviceApiClient({
        apiBase: 'http://127.0.0.1:5100',
        deviceToken: 'ldev_secret',
        fetchImpl: async (_input, init) => {
          if (String(_input).endsWith('/complete')) {
            completeBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ accepted: true }), { status: 200 });
        },
      });
      let startCalls = 0;
      const runner = new ExecutionRunner(client, {
        listProfiles: async () => [],
        startWorkflow: async () => { startCalls += 1; throw new Error('must not start'); },
        getRun: async () => undefined,
      }, logger, () => undefined);
      await runner.run(rawCommand(makeCommand()), wal, true);
      expect(startCalls).toBe(0);
      expect(completeBody.outcome).toBe('result_unknown');
      expect(wal.value.completeAcked).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Lankun generation operations', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function execute(
    operationType: 'generation_submit' | 'generation_check' | 'generation_download',
    run: LankunRunView,
    options: {
      walState?: Record<string, unknown>;
      recovery?: boolean;
      prepare?: (command: LankunCommand) => void;
    } = {},
  ) {
    const directory = mkdtempSync(join(tmpdir(), 'lankun-generation-'));
    directories.push(directory);
    const wal = ExecutionWal.create(directory, 'exec-1');
    if (options.walState) wal.update(options.walState);
    const command = makeGenerationCommand(operationType);
    options.prepare?.(command);

    const urls: string[] = [];
    const uploadedVideoNames: string[] = [];
    let completeBody: Record<string, unknown> = {};
    let startInputs: Record<string, unknown> = {};
    const client = new DeviceApiClient({
      apiBase: 'http://127.0.0.1:5100',
      deviceToken: 'ldev_secret',
      fetchImpl: async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith('/complete')) {
          completeBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/artifacts')) {
          return new Response(JSON.stringify({ artifact_key: 'artifact-key-1' }), {
            status: 200,
          });
        }
        if (url.endsWith('/generation-video')) {
          const form = init?.body;
          const file = form instanceof FormData ? form.get('file') : null;
          if (file && typeof file === 'object' && 'name' in file) {
            uploadedVideoNames.push(String(file.name));
          }
          return new Response(JSON.stringify({
            storage_key: 'generation-video-key',
            size: 5,
            sha256: 'video-sha256',
          }), { status: 200 });
        }
        if (url.includes('/generation-images/')) {
          return new Response(Buffer.from('image-bytes'), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const runner = new ExecutionRunner(client, {
      listProfiles: async () => [{ id: 'profile-1', name: '欧洲2' }],
      startWorkflow: async (input) => {
        startInputs = input.inputs;
        return run;
      },
      getRun: async () => run,
    }, logger, () => undefined);

    await runner.run(rawCommand(command), wal, options.recovery ?? false);
    return { directory, wal, completeBody, startInputs, urls, uploadedVideoNames };
  }

  it('提交前下载图片、记录空 SHA 的实际摘要，并注入多图 inputs 与 guard', async () => {
    const run: LankunRunView = {
      id: 'run-generation-1',
      status: 'succeeded',
      outputs: {
        step: 'wait_result',
        generation_result: JSON.stringify({ submitted: true, external_generation_task_id: 'ext-1' }),
      },
      artifacts: [],
    };
    const result = await execute('generation_submit', run);
    const expectedHash = createHash('sha256').update('image-bytes').digest('hex');

    expect(result.startInputs.image_paths).toHaveLength(1);
    expect(result.startInputs.image_path_0).toBe(
      join(result.directory, 'exec-1', 'images', '00-product.jpg'),
    );
    expect(result.startInputs.prompt).toBe('Make a video');
    expect(result.startInputs.lankun_final_guard_url).toContain('/final-click');
    expect(result.startInputs.lankun_final_guard_token).toBeTruthy();
    expect(result.wal.value.generationImages).toEqual([
      expect.objectContaining({ asset_id: 'asset-1', sha256: expectedHash, size: 11 }),
    ]);
    expect(result.completeBody).toMatchObject({
      outcome: 'succeeded',
      step: 'wait_result',
      bridge_run_id: 'run-generation-1',
      generation_result: { submitted: true, external_generation_task_id: 'ext-1' },
      artifacts: [],
    });
    expect(result.urls.some((url) => url.endsWith('/asset'))).toBe(false);
    expect(result.urls.some((url) => url.endsWith('/final-click-intent'))).toBe(false);
  });

  it('check 不请求提交 guard，generating 结果按一次成功检查上报', async () => {
    const run: LankunRunView = {
      id: 'run-check-1',
      status: 'succeeded',
      outputs: {
        generation_result: JSON.stringify({ status: 'generating', next_check_at: 'later' }),
      },
      artifacts: [],
    };
    const result = await execute('generation_check', run);

    expect(result.startInputs.lankun_final_guard_url).toBeUndefined();
    expect(result.completeBody).toMatchObject({
      outcome: 'succeeded',
      step: 'generation_check',
      bridge_run_id: 'run-check-1',
      generation_result: { status: 'generating', next_check_at: 'later' },
    });
    expect(result.urls.some((url) => url.endsWith('/final-click-intent'))).toBe(false);
  });

  it('submit 在 guard 后失败且没有 submitted=true 时上报 result_unknown', async () => {
    const run: LankunRunView = {
      id: 'run-submit-unknown',
      status: 'failed',
      error: 'browser disconnected',
      outputs: {
        step: 'submit_generation',
        generation_result: JSON.stringify({ submitted: false }),
      },
      artifacts: [],
      failure: {
        nodeId: 'fill_prompt',
        nodeKind: 'type',
        errorCode: 'E_RPA_NODE_FAILED',
        attempt: 1,
      },
    };
    const result = await execute('generation_submit', run, {
      walState: {
        bridgeRunId: 'run-submit-unknown',
        finalClickPermitGranted: true,
      },
    });

    expect(result.completeBody).toMatchObject({
      outcome: 'result_unknown',
      step: 'submit_generation',
      bridge_run_id: 'run-submit-unknown',
      generation_result: { submitted: false },
    });
    expect(result.completeBody.error).toMatchObject({
      code: 'GENERATION_SUBMISSION_UNKNOWN',
    });
  });

  it('submit 失败但 outputs 明确 submitted=true 时仍按成功上报', async () => {
    const run: LankunRunView = {
      id: 'run-submitted',
      status: 'failed',
      outputs: {
        step: 'capture_submitted',
        generation_result: JSON.stringify({ submitted: true }),
      },
      artifacts: [],
      failure: {
        nodeId: 'capture_submitted',
        nodeKind: 'screenshot',
        errorCode: 'E_RPA_NODE_FAILED',
        attempt: 1,
      },
    };
    const result = await execute('generation_submit', run, {
      walState: {
        bridgeRunId: 'run-submitted',
        finalClickPermitGranted: true,
      },
    });

    expect(result.completeBody).toMatchObject({
      outcome: 'succeeded',
      step: 'capture_submitted',
      generation_result: { submitted: true },
    });
  });

  it('download 单独上传视频，普通截图走 artifacts，并 complete video 字段', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lankun-download-artifacts-'));
    directories.push(directory);
    const videoPath = join(directory, 'generated.mp4');
    const screenshotPath = join(directory, 'download.png');
    writeFileSync(videoPath, 'video');
    writeFileSync(screenshotPath, 'screenshot');
    const run: LankunRunView = {
      id: 'run-download-1',
      status: 'succeeded',
      outputs: {
        step: 'archive_video',
        generation_result: JSON.stringify({ status: 'downloaded' }),
      },
      artifacts: [
        { kind: 'download', uri: videoPath },
        { kind: 'screenshot', uri: screenshotPath },
      ],
    };
    const result = await execute('generation_download', run, {
      prepare: (command) => { command.generation.images = []; },
    });

    expect(result.uploadedVideoNames).toEqual(['generated.mp4']);
    expect(result.completeBody).toMatchObject({
      outcome: 'succeeded',
      step: 'archive_video',
      bridge_run_id: 'run-download-1',
      generation_result: { status: 'downloaded' },
      video: {
        storage_key: 'generation-video-key',
        file_name: 'generated.mp4',
        size: 5,
        sha256: 'video-sha256',
      },
    });
    expect(result.completeBody.artifacts).toEqual([
      { kind: 'screenshot', uri: screenshotPath, storage_key: 'artifact-key-1' },
    ]);
    expect(result.urls.some((url) => url.endsWith('/final-click-intent'))).toBe(false);
  });
});

describe('Lankun local operational safety', () => {
  it('损坏的 agent.json 会安全回到关闭状态，不抛出到 JUNJIE IPC 初始化', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lankun-config-'));
    try {
      const first = new AgentConfigStore(dir);
      first.update({ enabled: true, deviceId: 'device-1' });
      writeFileSync(first.path, '{not-json');
      const recovered = new AgentConfigStore(dir);
      expect(recovered.value).toMatchObject({ enabled: false, deviceId: '' });
      expect(recovered.configurationError).toBe(true);
      recovered.update({ enabled: true });
      expect(recovered.configurationError).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('恢复时旧发布许可端口被占用会回退到随机端口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lankun-guard-'));
    const occupied = createTcpServer();
    const wal = ExecutionWal.create(dir, 'exec-guard');
    const client = new DeviceApiClient({
      apiBase: 'http://127.0.0.1:5100',
      deviceToken: 'ldev_secret',
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    const guard = new FinalClickGuard(client, wal, 'exec-guard');
    try {
      await new Promise<void>((resolve, reject) => {
        occupied.once('error', reject);
        occupied.listen(0, '127.0.0.1', () => resolve());
      });
      const address = occupied.address();
      if (!address || typeof address === 'string') throw new Error('missing test port');
      wal.update({ guardPort: address.port });

      const result = await guard.start();
      const guardPort = Number(new URL(result.url).port);
      expect(guardPort).toBeGreaterThan(0);
      expect(guardPort).not.toBe(address.port);
      expect(wal.value.guardPort).toBe(guardPort);
    } finally {
      await guard.stop();
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('普通失败确认上报后删除视频，结果未知时保留视频', async () => {
    for (const unknown of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), `lankun-video-${unknown}-`));
      try {
        const wal = ExecutionWal.create(dir, 'exec-1');
        wal.update({ bridgeRunId: 'run-1' });
        writeFileSync(wal.sourcePath, 'downloaded-video');
        const client = new DeviceApiClient({
          apiBase: 'http://127.0.0.1:5100',
          deviceToken: 'ldev_secret',
          fetchImpl: async (input) => {
            if (String(input).endsWith('/complete')) {
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }
            return new Response(JSON.stringify({ accepted: true }), { status: 200 });
          },
        });
        const run = unknown
          ? succeededRun({ posted: false, clicked: true, uncertain: true })
          : {
              id: 'run-1',
              status: 'failed' as const,
              error: 'before publish',
              outputs: {},
              artifacts: [],
            };
        const runner = new ExecutionRunner(client, {
          listProfiles: async () => [],
          startWorkflow: async () => { throw new Error('must not start a second run'); },
          getRun: async () => run,
        }, logger, () => undefined);
        await runner.run(rawCommand(makeCommand()), wal, false);
        expect(wal.value.completeAcked).toBe(true);
        expect(existsSync(wal.sourcePath)).toBe(unknown);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
