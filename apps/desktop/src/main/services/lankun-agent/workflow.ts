import { createHash } from 'node:crypto';
import { validateGraph } from '@shadowedge/rpa';
import type { RpaGraph } from '@shadowedge/core';
import type { JsonRecord, LankunCommand, LankunRunView } from './protocol.js';
import { asRecord, isRpaGraph, text } from './protocol.js';
import { ExecutionFailure, type ExecutionOutcome } from './errors.js';

export type GenerationOutcome = Exclude<ExecutionOutcome, 'failed'> | 'succeeded';

const FINAL_NODES = new Set([
  'submit_publish',
  'wait_post_publish_settle',
  'extract_post_publish',
  'capture_post_publish',
]);

export interface PreparedWorkflow {
  name: string;
  graph: RpaGraph;
  inputsSchema?: unknown;
  inputs: Record<string, unknown>;
}

export function prepareWorkflow(command: LankunCommand, videoPath: string): PreparedWorkflow {
  const workflow = loadCloudWorkflow(command, { publish_clicked: false });
  const inputs = asRecord(command.workflow.inputs);
  return {
    ...workflow,
    inputs: { ...inputs, video_path: videoPath },
  };
}

export function prepareGenerationWorkflow(
  command: LankunCommand,
  imagePaths: string[],
): PreparedWorkflow {
  const workflow = loadCloudWorkflow(command, { submission_attempted: false });
  const inputs = asRecord(command.workflow.inputs);
  const generationInputs: Record<string, unknown> = {
    ...inputs,
    operation_type: command.operationType,
    generation_job_id: command.generationJobId,
    region: command.generation.region,
    tiktok_product_id: command.generation.tiktokProductId,
    prompt: command.generation.prompt,
    external_generation_task_id: command.generation.externalGenerationTaskId,
    image_paths: [...imagePaths],
    image_paths_json: JSON.stringify(imagePaths),
  };
  imagePaths.forEach((path, index) => {
    generationInputs[`image_path_${index}`] = path;
  });
  return {
    ...workflow,
    inputs: generationInputs,
  };
}

function loadCloudWorkflow(
  command: LankunCommand,
  intentDetails: JsonRecord,
): Omit<PreparedWorkflow, 'inputs'> {
  const workflow = command.workflow;
  if (workflow.source !== 'cloud_compiled' || !isRpaGraph(workflow.graph)) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端任务缺少有效的已编译 workflow，已在启动前停止',
      'cloud_workflow_missing',
      intentDetails,
    );
  }
  verifySnapshotHash(command, intentDetails);
  const validation = validateGraph(workflow.graph);
  if (!validation.valid) {
    throw new ExecutionFailure(
      'needs_attention',
      `云端 workflow 图无效: ${validation.errors.slice(0, 3).join('；')}`,
      'cloud_workflow_invalid',
      intentDetails,
    );
  }
  return {
    name: text(workflow.name, 'lankun-rpa-workflow'),
    graph: workflow.graph,
    inputsSchema: workflow.inputsSchema,
  };
}

export function applyGuardInputs(
  inputs: Record<string, unknown>,
  guard: { url: string; token: string },
): Record<string, unknown> {
  return {
    ...inputs,
    lankun_final_guard_url: guard.url,
    lankun_final_guard_token: guard.token,
  };
}

export function resolveInstanceName(command: LankunCommand): string {
  return text(command.browserProfile.instance_name) ||
    text(command.executionPlan.junjie_instance);
}

export interface RunInterpretation {
  published: boolean;
  awaitingConfirmation: boolean;
  evaluation: JsonRecord;
  publish: JsonRecord;
  artifacts: LankunRunView['artifacts'];
  prePublishScreenshot: string;
  postPublishScreenshot: string;
  outputsArtifact: string;
}

export function interpretRun(
  run: LankunRunView,
  plan: JsonRecord,
  runId: string,
): RunInterpretation {
  const outputs = run.outputs;
  const publish = parsePublishResult(outputs.publish_result);
  const artifacts = run.artifacts;
  const evaluation = evaluateOutputs(outputs, plan, artifacts);

  if (run.status !== 'succeeded') {
    const failureNode = run.failure?.nodeId ?? '';
    if (FINAL_NODES.has(failureNode) || publish.clicked === true) {
      throw new ExecutionFailure(
        'result_unknown',
        '最终发布阶段中断，无法确认视频是否已发出；请先核对 TikTok，禁止直接重发',
        'PUBLISH_OUTCOME_UNKNOWN',
        { run_id: runId, status: run.status, failure: run.failure, publish, artifacts },
      );
    }
    throw new ExecutionFailure(
      'needs_attention',
      `JUNJIE RPA ${run.status}: ${run.error || run.failure?.errorCode || '未知错误'}`,
      'rpa_run_failed',
      {
        run_id: runId,
        status: run.status,
        failure: run.failure,
        publish_clicked: false,
        artifacts,
      },
    );
  }

  if (evaluation.ok !== true) {
    throw new ExecutionFailure(
      'needs_attention',
      '发布前检查未通过，需要人工核对页面后再继续',
      'dry_run_checks_failed',
      { run_id: runId, evaluation, publish_clicked: false, artifacts },
    );
  }

  const dryRun = plan.dry_run !== false;
  if (dryRun) {
    return {
      published: false,
      awaitingConfirmation: true,
      evaluation,
      publish,
      artifacts,
      ...artifactPaths(artifacts),
    };
  }

  if (publish.posted === true) {
    return {
      published: true,
      awaitingConfirmation: false,
      evaluation,
      publish,
      artifacts,
      ...artifactPaths(artifacts),
    };
  }

  if (publish.uncertain === true || publish.clicked === true ||
    Object.keys(publish).length === 0) {
    throw new ExecutionFailure(
      'result_unknown',
      '最终发布已点击或发布结果无法确认；请先核对 TikTok，禁止直接重发',
      'PUBLISH_OUTCOME_UNKNOWN',
      { run_id: runId, publish, artifacts },
    );
  }

  throw new ExecutionFailure(
    'needs_attention',
    '脚本未确认点击最终发布按钮，任务仍停在发布前，可修正后安全重试',
    'publish_not_clicked',
    { run_id: runId, publish_clicked: false, publish, artifacts },
  );
}

function verifySnapshotHash(command: LankunCommand, intentDetails: JsonRecord): void {
  const workflow = command.workflow;
  const expected = text(workflow.workflow_sha256) || text(workflow.sha256) ||
    command.workflowSha256;
  if (!expected) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端 workflow 缺少快照哈希，已在启动前停止',
      'workflow_hash_missing',
      intentDetails,
    );
  }
  const canonical = canonicalJson({
    adapter_id: workflow.adapter_id || command.executionPlan.adapter_id,
    adapter_version: workflow.adapter_version || command.executionPlan.adapter_version,
    graph: workflow.graph,
  });
  const actual = createHash('sha256').update(canonical).digest('hex');
  if (actual !== expected) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端 workflow 快照哈希校验失败，已在启动前停止',
      'workflow_hash_mismatch',
      intentDetails,
    );
  }
  const expectedPlan = text(workflow.plan_sha256);
  if (expectedPlan) {
    const actualPlan = createHash('sha256')
      .update(canonicalJson(command.executionPlan))
      .digest('hex');
    if (actualPlan !== expectedPlan) {
      throw new ExecutionFailure(
        'needs_attention',
        '云端执行计划快照哈希校验失败，已在启动前停止',
        'plan_hash_mismatch',
        intentDetails,
      );
    }
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function parsePublishResult(raw: unknown): JsonRecord {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return asRecord(parsed);
    } catch {
      return { uncertain: true, reason: 'INVALID_PUBLISH_RESULT_JSON' };
    }
  }
  return asRecord(raw);
}

export function parseGenerationResult(raw: unknown): JsonRecord {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return asRecord(parsed);
    } catch {
      return { uncertain: true, reason: 'INVALID_GENERATION_RESULT_JSON' };
    }
  }
  return asRecord(raw);
}

export function explicitGenerationOutcome(result: JsonRecord): GenerationOutcome | undefined {
  const explicit = text(result.outcome) || text(result.complete_outcome);
  if (['retry', 'needs_attention', 'result_unknown', 'succeeded'].includes(explicit)) {
    return explicit as GenerationOutcome;
  }
  if (result.result_unknown === true || result.submission_unknown === true ||
    result.uncertain === true) return 'result_unknown';
  if (result.needs_attention === true) return 'needs_attention';
  if (result.retry === true || result.retryable === true) return 'retry';

  const status = (text(result.status) || text(result.generation_status)).toLowerCase();
  if (['unknown', 'submission_unknown', 'result_unknown', 'uncertain'].includes(status)) {
    return 'result_unknown';
  }
  if (['failed', 'error', 'needs_attention', 'attention_required', 'blocked'].includes(status)) {
    return 'needs_attention';
  }
  if (['retry', 'retrying', 'retry_wait'].includes(status)) return 'retry';
  return undefined;
}

/** 失败节点是否已到达提交意图 guard，或位于提交节点之后。 */
export function failureAfterGenerationGuard(graph: RpaGraph, failureNodeId: string): boolean {
  if (!failureNodeId) return false;
  if (failureNodeId === 'submit_generation' || failureNodeId.includes('submit_generation')) {
    return true;
  }
  const guardIds = Object.values(graph.nodes).filter((node) => {
    if (node.kind !== 'http') return false;
    const url = text(node.params.url);
    return url.includes('lankun_final_guard_url') ||
      url.includes('/final-click') ||
      /submission_intent|generation_intent/i.test(node.id);
  }).map((node) => node.id);
  if (guardIds.includes(failureNodeId)) return true;

  const pending = [...guardIds];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === failureNodeId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = graph.nodes[id];
    if (!node) continue;
    if (typeof node.next === 'string') pending.push(node.next);
    if (typeof node.elseNext === 'string') pending.push(node.elseNext);
    if (node.kind === 'loop' && typeof node.params.body === 'string') {
      pending.push(node.params.body);
    }
  }
  return false;
}

function evaluateOutputs(
  outputs: Record<string, string | null>,
  plan: JsonRecord,
  artifacts: LankunRunView['artifacts'],
): JsonRecord {
  const afterUpload = outputs.page_after_upload ?? '';
  const prePublish = outputs.pre_publish_body ?? '';
  const combined = `${afterUpload}\n${prePublish}`;
  const uploadFailed = [
    '上传失败', '上传出错', '视频上传失败', 'Upload failed', 'Video upload failed',
  ].some((token) => afterUpload.includes(token));
  const checks: Array<{ name: string; passed: boolean; message: string }> = [
    { name: 'upload_not_failed', passed: !uploadFailed, message: '页面不能出现上传失败' },
  ];

  const translation = asRecord(plan.translation);
  const translationWanted = translation.enabled === true;
  const probe = (outputs.auto_translate_available ?? '').trim();
  const translationVisible = ['按地区自动翻译', 'Auto-translate by region', '原始视频语言']
    .some((token) => combined.includes(token));
  if (!translationWanted) {
    checks.push({
      name: 'auto_translation_not_required',
      passed: true,
      message: '该地区不支持或未启用网页自动翻译，已按计划跳过',
    });
  } else if (probe === 'available') {
    checks.push({
      name: 'auto_translation_panel_visible',
      passed: translationVisible,
      message: '已启用自动翻译，发布前必须看到自动翻译区域',
    });
  } else {
    checks.push({
      name: 'auto_translation_skipped',
      passed: true,
      message: '页面未提供自动翻译面板，已跳过并继续',
    });
  }

  const targets = Array.isArray(plan.targets) ? plan.targets : [];
  const primary = targets.map(asRecord).find((target) => target.selected !== false);
  const productId = text(primary?.product_id);
  const artifactUris = artifacts.map((item) => item.uri);
  const productBindingEvidence = artifactUris.some(
    (uri) => uri.includes('product_binding') || uri.includes('pre_publish'),
  );
  const productVisible = !productId || combined.includes(productId) || productBindingEvidence;
  checks.push({
    name: 'primary_product_visible',
    passed: productVisible,
    message: `页面必须能核对商品 ID ${productId} 或保留商品绑定截图`,
  });

  const evidenceCaptured = artifacts.length > 0 || Object.keys(outputs).some(
    (key) => key.endsWith('page_loaded') || key.endsWith('after_upload') ||
      key.endsWith('pre_publish') || key.endsWith('product_binding'),
  );
  checks.push({
    name: 'evidence_captured',
    passed: evidenceCaptured,
    message: '必须保存发布前证据截图',
  });
  const ok = checks.every((check) => check.passed);
  return { ok, status: ok ? 'passed' : 'needs_attention', checks };
}

function artifactPaths(artifacts: LankunRunView['artifacts']) {
  const screenshots = artifacts.filter((item) => item.kind === 'screenshot').map((item) => item.uri);
  return {
    prePublishScreenshot: screenshots.find((uri) => uri.includes('pre_publish')) ?? '',
    postPublishScreenshot: screenshots.find((uri) => uri.includes('post_publish')) ?? '',
    outputsArtifact: artifacts.find((item) => item.kind === 'json')?.uri ?? '',
  };
}
