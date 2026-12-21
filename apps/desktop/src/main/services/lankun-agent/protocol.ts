import type { RpaGraph, RpaRun } from '@shadowedge/core';

export type JsonRecord = Record<string, unknown>;

export const AGENT_VERSION = '0.2.0';
export const AGENT_CAPABILITIES = {
  junjie_bridge: true,
  native_desktop_agent: true,
  generation_workflows: true,
} as const;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

export function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function number(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export interface LankunAsset {
  downloadUrl: string;
  sha256: string;
  fileSize: number;
}

export const GENERATION_OPERATIONS = [
  'generation_submit',
  'generation_check',
  'generation_download',
] as const;

export type GenerationOperation = typeof GENERATION_OPERATIONS[number];

export interface LankunGenerationImage {
  assetId: string;
  fileName: string;
  downloadUrl: string;
  sha256: string;
  fileSize: number;
  contentType: string;
}

export interface LankunGeneration {
  region: string;
  tiktokProductId: string;
  prompt: string;
  images: LankunGenerationImage[];
  externalGenerationTaskId: string;
  externalGenerationExecuteId: string;
  imageCount?: number;
}

export interface LankunCommand {
  executionId: string;
  bridgeRunId: string;
  operationType: string;
  generationJobId: string;
  generation: LankunGeneration;
  workflowSha256: string;
  submissionIntentAt: string;
  job: JsonRecord;
  browserProfile: JsonRecord;
  asset: LankunAsset;
  workflow: JsonRecord;
  executionPlan: JsonRecord;
}

export function parseCommand(value: unknown): LankunCommand {
  const data = asRecord(value);
  const executionId = text(data.execution_id);
  if (!executionId) throw new Error('云端任务缺少 execution_id');
  const asset = asRecord(data.asset);
  const generation = asRecord(data.generation);
  const images = Array.isArray(generation.images) ? generation.images : [];
  return {
    executionId,
    bridgeRunId: text(data.bridge_run_id),
    operationType: text(data.operation_type, 'publish') || 'publish',
    generationJobId: text(data.generation_job_id) || text(generation.job_id),
    generation: {
      region: text(generation.region),
      tiktokProductId: text(generation.tiktok_product_id),
      prompt: text(generation.prompt),
      images: images.map((value) => {
        const image = asRecord(value);
        return {
          assetId: text(image.asset_id),
          fileName: text(image.file_name),
          downloadUrl: text(image.download_url),
          sha256: text(image.sha256),
          fileSize: number(image.file_size ?? image.size),
          contentType: text(image.content_type) || text(image.mime_type),
        };
      }),
      externalGenerationTaskId: text(generation.external_generation_task_id),
      externalGenerationExecuteId: text(generation.external_generation_execute_id),
      imageCount: generation.image_count === undefined &&
        generation.expected_image_count === undefined
        ? undefined
        : number(generation.image_count ?? generation.expected_image_count, -1),
    },
    workflowSha256: text(data.workflow_sha256),
    submissionIntentAt: text(data.submission_intent_at) ||
      text(generation.submission_intent_at),
    job: asRecord(data.job),
    browserProfile: asRecord(data.browser_profile),
    asset: {
      downloadUrl: text(asset.download_url),
      sha256: text(asset.sha256),
      fileSize: number(asset.file_size),
    },
    workflow: asRecord(data.workflow),
    executionPlan: asRecord(data.execution_plan),
  };
}

export function isGenerationOperation(operation: string): operation is GenerationOperation {
  return (GENERATION_OPERATIONS as readonly string[]).includes(operation);
}

export interface LankunRunView {
  id: string;
  status: RpaRun['status'];
  error?: string;
  outputs: Record<string, string | null>;
  artifacts: RpaRun['artifacts'];
  failure?: RpaRun['failure'];
}

export function toRunView(run: RpaRun): LankunRunView {
  return {
    id: run.id,
    status: run.status,
    error: run.error,
    outputs: { ...(run.outputs ?? {}) },
    artifacts: [...run.artifacts],
    failure: run.failure,
  };
}

export interface LankunHeartbeatResponse {
  acceptingJobs: boolean;
  currentExecutionId: string;
}

export function parseHeartbeat(value: unknown): LankunHeartbeatResponse {
  const data = asRecord(value);
  return {
    acceptingJobs: data.accepting_jobs !== false,
    currentExecutionId: text(data.current_execution_id),
  };
}

/** 仅识别云端明确表达的失约/取消；普通 200 响应和 accepting_jobs=false 不视为失约。 */
export function executionHeartbeatStopReason(value: unknown): 'lease_lost' | 'cancelled' | '' {
  if (!isRecord(value)) return '';
  const records = [value, asRecord(value.execution), asRecord(value.job)];
  for (const record of records) {
    if (record.renewed === false || record.lease_lost === true || record.lease_valid === false ||
      record.owned === false || record.is_owner === false) {
      return 'lease_lost';
    }
    if (record.cancelled === true || record.canceled === true ||
      record.cancel_requested === true || record.stop_requested === true) {
      return 'cancelled';
    }
    const status = text(record.status).toLowerCase();
    if (['cancelled', 'canceled', 'lease_lost', 'lease_expired', 'not_owner'].includes(status)) {
      return status.includes('cancel') ? 'cancelled' : 'lease_lost';
    }
  }
  return '';
}

export function parseEnrollment(value: unknown): {
  deviceId: string;
  deviceToken: string;
  workspaceId: string;
} {
  const data = asRecord(value);
  const deviceId = text(data.device_id);
  const deviceToken = text(data.device_token);
  if (!deviceId || !deviceToken) throw new Error('配对响应缺少设备凭据');
  return { deviceId, deviceToken, workspaceId: text(data.workspace_id) };
}

export function isRpaGraph(value: unknown): value is RpaGraph {
  if (!isRecord(value) || !isRecord(value.nodes) || typeof value.entry !== 'string') {
    return false;
  }
  return Object.values(value.nodes).every(
    (node) => isRecord(node) && typeof node.id === 'string' && typeof node.kind === 'string',
  );
}

export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 500);
  return String(error).slice(0, 500);
}
