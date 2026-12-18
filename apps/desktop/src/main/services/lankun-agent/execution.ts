import { existsSync, statSync } from 'node:fs';
import type { Logger } from '@shadowedge/core';
import type { DeviceApiClient } from './api-client.js';
import { ExecutionFailure } from './errors.js';
import { FinalClickGuard } from './final-click-guard.js';
import {
  asRecord,
  parseCommand,
  safeErrorMessage,
  text,
  type JsonRecord,
  type LankunCommand,
  type LankunRunView,
} from './protocol.js';
import type { ExecutionWal } from './wal.js';
import {
  applyGuardInputs,
  interpretRun,
  prepareWorkflow,
  resolveInstanceName,
  type RunInterpretation,
} from './workflow.js';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 29 * 60_000 + 50_000;

export interface LankunRuntime {
  listProfiles(): Promise<Array<{ id: string; name: string }>>;
  startWorkflow(input: {
    name: string;
    graph: unknown;
    inputsSchema?: unknown;
    profileId: string;
    inputs: Record<string, unknown>;
  }): Promise<LankunRunView>;
  getRun(runId: string): Promise<LankunRunView | undefined>;
}

export class ExecutionRunner {
  private heartbeatTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly client: DeviceApiClient,
    private readonly runtime: LankunRuntime,
    private readonly logger: Logger,
    private readonly onStep: (step: string) => void,
  ) {}

  async run(commandValue: unknown, wal: ExecutionWal, recovery: boolean): Promise<void> {
    const command = parseCommand(commandValue);
    wal.saveCommand(commandValue);
    if (command.bridgeRunId && !wal.bridgeRunId) {
      wal.update({ bridgeRunId: command.bridgeRunId });
    }
    let guard: FinalClickGuard | undefined;
    this.startHeartbeat(command.executionId);
    try {
      let run: LankunRunView;
      let interpretation: RunInterpretation;
      try {
        if (recovery) this.assertRecoverable(wal);

        const runId = wal.bridgeRunId;
        let profileId = '';
        let prepared: ReturnType<typeof prepareWorkflow> | undefined;
        if (!runId) {
          await this.downloadVideo(command, wal);
          const instanceName = resolveInstanceName(command);
          const profiles = await this.runtime.listProfiles();
          const profile = profiles.find((item) => item.name === instanceName);
          if (!profile) {
            throw new ExecutionFailure(
              'needs_attention',
              `JUNJIE 实例不存在或 Bridge 不可见: ${instanceName}`,
              'junjie_profile_not_found',
              { publish_clicked: false },
            );
          }
          profileId = profile.id;
          prepared = prepareWorkflow(command, wal.sourcePath);
        }

        guard = new FinalClickGuard(this.client, wal, command.executionId);
        const guardConfig = await guard.start();

        let activeRunId = runId;
        if (!activeRunId && prepared && profileId) {
          await this.emit(wal, 'bridge_starting', { step: 'bridge_starting' });
          wal.update({ bridgeStartAuthorized: true, phase: 'bridge_starting' });
          try {
            const started = await this.runtime.startWorkflow({
              name: prepared.name,
              graph: prepared.graph,
              inputsSchema: prepared.inputsSchema,
              profileId,
              inputs: applyGuardInputs(prepared.inputs, guardConfig),
            });
            activeRunId = started.id;
            wal.update({ bridgeRunId: started.id, phase: 'running' });
            try {
              await this.emit(wal, 'bridge_run_started', {
                step: 'bridge_run_started',
                status: 'running',
                bridge_run_id: started.id,
              });
            } catch (error) {
              // 本地 WAL 已保存 run id；事件上报失败可在下次启动时补报。
              this.logger.warn('Bridge run id 事件上报失败', { error: safeErrorMessage(error) });
            }
          } catch (error) {
            if (error instanceof ExecutionFailure) throw error;
            throw new ExecutionFailure(
              'result_unknown',
              `创建 JUNJIE 运行后连接中断，无法排除流程已经启动: ${safeErrorMessage(error)}`,
              'bridge_start_uncertain',
              { publish_clicked: null },
            );
          }
        }

        if (!activeRunId) {
          throw new ExecutionFailure(
            'retry',
            '未能恢复 JUNJIE run id，可在确认未启动后重试',
            'bridge_run_missing',
            { publish_clicked: false },
          );
        }
        run = await this.waitForRun(activeRunId);
        interpretation = interpretRun(run, command.executionPlan, activeRunId);
      } catch (error) {
        // 结果上报失败不能被当成执行失败，否则会用 retry/unknown 覆盖已保存的成功结果。
        await this.completeError(command, wal, error, recovery);
        return;
      }
      await this.completeSuccess(command, run, interpretation, wal);
    } finally {
      this.stopHeartbeat();
      await guard?.stop().catch(() => undefined);
    }
  }

  private assertRecoverable(wal: ExecutionWal): void {
    const state = wal.value;
    if (state.stateReadError || state.walMissing ||
      (state.bridgeStartAuthorized && !state.bridgeRunId)) {
      throw new ExecutionFailure(
        'result_unknown',
        'Agent 在确认 Bridge run id 前重启，无法排除发布流程已经启动；请先核对 Bridge run 与 TikTok，禁止直接重发',
        'PUBLISH_OUTCOME_UNKNOWN',
        { run_id: state.bridgeRunId, publish_clicked: null },
      );
    }
    if (!state.bridgeRunId) {
      throw new ExecutionFailure(
        'retry',
        'Agent 在 Bridge run 创建前重启，可安全重新排队',
        'agent_restart_before_run',
        { publish_clicked: false },
      );
    }
  }

  private async downloadVideo(command: LankunCommand, wal: ExecutionWal): Promise<void> {
    if (existsSync(wal.sourcePath) && statSync(wal.sourcePath).size > 0) return;
    if (!command.asset.downloadUrl) {
      throw new ExecutionFailure(
        'needs_attention',
        '执行命令缺少视频下载地址',
        'asset_missing',
        { publish_clicked: false },
      );
    }
    this.onStep('downloading_video');
    await this.emit(wal, 'download_started', {
      step: 'downloading_video',
      status: 'downloading',
    });
    try {
      await this.client.downloadAsset(
        command.asset.downloadUrl,
        wal.sourcePath,
        command.asset.fileSize,
        command.asset.sha256,
      );
    } catch (error) {
      if (error instanceof ExecutionFailure) throw error;
      throw new ExecutionFailure(
        'retry',
        `视频下载失败: ${safeErrorMessage(error)}`,
        'asset_download_failed',
        { publish_clicked: false },
      );
    }
  }

  private async waitForRun(runId: string): Promise<LankunRunView> {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const run = await this.runtime.getRun(runId);
      if (!run) {
        throw new ExecutionFailure(
          'result_unknown',
          `JUNJIE 重启后找不到原运行 ${runId}；请先核对浏览器和 TikTok，禁止直接重发`,
          'bridge_run_lost',
          { run_id: runId },
        );
      }
      this.onStep(run.status === 'running' ? 'running_publish_workflow' : run.status);
      if (TERMINAL.has(run.status)) return run;
      await delay(POLL_INTERVAL_MS);
    }
    throw new ExecutionFailure(
      'result_unknown',
      '等待 JUNJIE 发布结果超时，无法确认是否已经发布',
      'bridge_run_timeout',
      { run_id: runId },
    );
  }

  private async completeSuccess(
    command: LankunCommand,
    run: LankunRunView,
    result: RunInterpretation,
    wal: ExecutionWal,
  ): Promise<void> {
    const artifacts: Array<LankunRunView['artifacts'][number] & { storage_key?: string }> =
      result.artifacts.map((item) => ({ ...item }));
    const uriToKey = new Map<string, string>();
    for (const artifact of artifacts) {
      if (!existsSync(artifact.uri)) continue;
      try {
        if (statSync(artifact.uri).size > 12 * 1024 * 1024) continue;
        const uploaded = await this.client.uploadArtifact(command.executionId, artifact.uri);
        const index = artifacts.findIndex((item) => item.uri === artifact.uri);
        if (index >= 0 && uploaded.artifactKey) {
          artifacts[index] = { ...artifacts[index], storage_key: uploaded.artifactKey };
        }
        if (uploaded.artifactKey) uriToKey.set(artifact.uri, uploaded.artifactKey);
      } catch (error) {
        this.logger.warn('执行证据上传失败', { error: safeErrorMessage(error) });
      }
    }
    const preferred = result.postPublishScreenshot || result.prePublishScreenshot;
    const payload: JsonRecord = result.published ? {
      outcome: 'succeeded',
      step: 'published',
      bridge_run_id: run.id,
      screenshot_key: uriToKey.get(preferred) ?? '',
      dom_snapshot_key: uriToKey.get(result.outputsArtifact) ?? '',
      artifacts,
      publish_result: result.publish,
      post_status: 'SUCCESS',
    } : {
      outcome: 'awaiting_confirmation',
      step: 'awaiting_manual_confirm',
      bridge_run_id: run.id,
      screenshot_key: uriToKey.get(result.prePublishScreenshot) ?? '',
      dom_snapshot_key: uriToKey.get(result.outputsArtifact) ?? '',
      artifacts,
      evaluation: result.evaluation,
    };
    await this.reportComplete(command.executionId, payload, wal);
  }

  private async completeError(
    command: LankunCommand,
    wal: ExecutionWal,
    error: unknown,
    recovery: boolean,
  ): Promise<void> {
    const state = wal.value;
    let failure: ExecutionFailure;
    if (error instanceof ExecutionFailure) {
      failure = error;
    } else {
      failure = new ExecutionFailure(
        'retry',
        safeErrorMessage(error) || 'Agent 执行异常',
        'agent_execution_error',
        {},
      );
    }
    let outcome = failure.outcome;
    if (state.finalClickPermitGranted) outcome = 'result_unknown';
    if (recovery && state.bridgeRunId && outcome === 'retry') outcome = 'result_unknown';
    const details: JsonRecord = { ...failure.details };
    if (state.bridgeRunId) details.run_id = state.bridgeRunId;
    if (state.finalClickPermitGranted) details.final_click_permit_granted = true;
    const errorPayload = {
      ...failure.toErrorPayload(),
      details,
    };
    const payload: JsonRecord = {
      outcome,
      step: outcome,
      bridge_run_id: state.bridgeRunId,
      error: errorPayload,
    };
    this.logger.warn('Lankun 执行结束', {
      executionId: command.executionId,
      outcome,
      code: failure.code,
    });
    await this.reportComplete(command.executionId, payload, wal);
  }

  private async reportComplete(
    executionId: string,
    payload: JsonRecord,
    wal: ExecutionWal,
  ): Promise<void> {
    wal.saveComplete(payload);
    await this.client.complete(executionId, payload);
    wal.update({ completeAcked: true, phase: 'completed' });
    const outcome = text(payload.outcome);
    if (outcome !== 'result_unknown') {
      // retry/needs_attention 已明确没有发布结果悬念；需要时可从云端重新下载。
      // result_unknown 必须保留原视频，供人工核查后安全重试。
      wal.removeDownloadedVideo();
    }
  }

  private async emit(wal: ExecutionWal, type: string, payload: JsonRecord): Promise<void> {
    const event = wal.queueEvent(type, payload);
    await this.client.event(wal.value.executionId, event.clientEventId, type, payload);
    wal.markEventSent(event.clientEventId);
  }

  private startHeartbeat(executionId: string): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      void this.client.executionHeartbeat(executionId).catch((error: unknown) => {
        this.logger.warn('执行心跳上报失败', { error: safeErrorMessage(error) });
      });
    }, 15_000);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }
}

export function commandJobSummary(command: unknown): {
  jobId?: string;
  region?: string;
  shopId?: string;
} {
  const job = asRecord(asRecord(command).job);
  return {
    jobId: text(job.job_id) || undefined,
    region: text(job.region) || undefined,
    shopId: text(job.shop_id) || undefined,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
