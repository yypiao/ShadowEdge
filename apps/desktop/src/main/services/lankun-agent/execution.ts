import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  isShadowEdgeError,
  ShadowEdgeError,
  type AccountAutofillResult,
  type Logger,
  type ProfileClearSiteDataInput,
  type ProfileClearSiteDataResult,
  type ProfileOpenUrlInput,
  type ProfileOpenUrlResult,
  type Uuid,
} from '@shadowedge/core';
import type { DeviceApiClient } from './api-client.js';
import { isAuthExpiredLankunRun, recoverCrossBorderSession } from './auth-recovery.js';
import { ExecutionFailure, type ExecutionOutcome } from './errors.js';
import { FinalClickGuard } from './final-click-guard.js';
import {
  asRecord,
  executionHeartbeatStopReason,
  isRpaGraph,
  isGenerationOperation,
  parseCommand,
  safeErrorMessage,
  text,
  type JsonRecord,
  type LankunCommand,
  type LankunRunView,
} from './protocol.js';
import type { ExecutionWal } from './wal.js';
import {
  assessGenerationSubmission,
  applyGuardInputs,
  explicitGenerationOutcome,
  failureAfterGenerationGuard,
  generationTaskIdentityError,
  resolveProfileForCommand,
  type GenerationOutcome,
  interpretRun,
  type LankunProfile,
  parseGenerationResult,
  prepareGenerationWorkflow,
  prepareWorkflow,
  validateGenerationImagePlan,
  type RunInterpretation,
} from './workflow.js';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 29 * 60_000 + 50_000;

export interface LankunRuntime {
  listProfiles(): Promise<LankunProfile[]>;
  startWorkflow(input: {
    name: string;
    graph: unknown;
    inputsSchema?: unknown;
    profileId: string;
    inputs: Record<string, unknown>;
  }): Promise<LankunRunView>;
  getRun(runId: string): Promise<LankunRunView | undefined>;
  cancelRun?(runId: string): Promise<void>;
  clearSiteData?(input: ProfileClearSiteDataInput): Promise<ProfileClearSiteDataResult>;
  openUrl?(input: ProfileOpenUrlInput): Promise<ProfileOpenUrlResult>;
  focusProfile?(profileId: Uuid): Promise<void>;
  autofillProfile?(input: {
    profileId: Uuid;
    submit?: boolean;
    targetOrigin?: string;
    allowedDomains?: string[];
  }): Promise<{ accountFound: boolean; result?: AccountAutofillResult }>;
}

export class ExecutionRunner {
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatInFlight?: Promise<void>;
  private activeRunId = '';
  private leaseLostFailure?: ExecutionFailure;

  constructor(
    private readonly client: DeviceApiClient,
    private readonly runtime: LankunRuntime,
    private readonly logger: Logger,
    private readonly onStep: (step: string, runId?: string) => void,
  ) {}

  async run(commandValue: unknown, wal: ExecutionWal, recovery: boolean): Promise<void> {
    const command = parseCommand(commandValue);
    wal.saveCommand(commandValue);
    if (command.bridgeRunId && !wal.bridgeRunId) {
      wal.update({ bridgeRunId: command.bridgeRunId });
    }
    if (isGenerationOperation(command.operationType)) {
      await this.runGeneration(command, wal, recovery);
      return;
    }
    if (command.operationType !== 'publish') {
      await this.completeError(
        command,
        wal,
        new ExecutionFailure(
          'needs_attention',
          `不支持的云端操作类型: ${command.operationType}`,
          'unsupported_operation_type',
        ),
        recovery,
      );
      return;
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
          const profiles = await this.runtime.listProfiles();
          const profile = resolveProfileForCommand(command, profiles);
          profileId = profile.id;
          prepared = prepareWorkflow(command, wal.sourcePath);
        }

        guard = new FinalClickGuard(this.client, wal, command.executionId);
        const guardConfig = await guard.start();

        let activeRunId = runId;
        if (!activeRunId && prepared && profileId) {
          this.throwIfLeaseLost();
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
            this.activeRunId = started.id;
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
        if (
          !recovery &&
          prepared &&
          profileId &&
          isAuthExpiredLankunRun(run) &&
          this.runtime.clearSiteData &&
          this.runtime.openUrl &&
          this.runtime.autofillProfile
        ) {
          this.throwIfLeaseLost();
          await this.emit(wal, 'auth_recovery_started', { step: 'auth_recovery_started' });
          const recovered = await recoverCrossBorderSession(
            {
              startWorkflow: (input) => this.runtime.startWorkflow(input),
              clearSiteData: (input) => this.runtime.clearSiteData!(input),
              openUrl: (input) => this.runtime.openUrl!(input),
              focusProfile: this.runtime.focusProfile
                ? (id) => this.runtime.focusProfile!(id)
                : undefined,
              autofillProfile: (input) => this.runtime.autofillProfile!(input),
            },
            profileId as Uuid,
            (watchId) => this.waitForRun(watchId),
          );
          await this.emit(wal, 'auth_recovered_retrying', {
            step: 'auth_recovered_retrying',
            ...recovered,
          });
          this.throwIfLeaseLost();
          const restarted = await this.runtime.startWorkflow({
            name: prepared.name,
            graph: prepared.graph,
            inputsSchema: prepared.inputsSchema,
            profileId,
            inputs: applyGuardInputs(prepared.inputs, guardConfig),
          });
          activeRunId = restarted.id;
          this.activeRunId = restarted.id;
          wal.update({ bridgeRunId: restarted.id, phase: 'running' });
          await this.emit(wal, 'bridge_run_started', {
            step: 'bridge_run_started',
            status: 'running',
            bridge_run_id: restarted.id,
          }).catch(() => undefined);
          run = await this.waitForRun(activeRunId);
        }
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

  private async runGeneration(
    command: LankunCommand,
    wal: ExecutionWal,
    recovery: boolean,
  ): Promise<void> {
    this.startHeartbeat(command.executionId);
    let guard: FinalClickGuard | undefined;
    let run: LankunRunView | undefined;
    let executionError: unknown;

    try {
      try {
        if (recovery) this.assertGenerationRecoverable(command, wal);

        const runId = wal.bridgeRunId;
        let profileId = '';
        let prepared: ReturnType<typeof prepareGenerationWorkflow> | undefined;
        if (!runId) {
          if (command.operationType === 'generation_submit') {
            validateGenerationImagePlan(command);
          }
          const profiles = await this.runtime.listProfiles();
          const profile = resolveProfileForCommand(command, profiles);
          profileId = profile.id;
          const imagePaths = await this.downloadGenerationImages(command, wal);
          prepared = prepareGenerationWorkflow(command, imagePaths);
        }

        let guardConfig: { url: string; token: string } | undefined;
        if (command.operationType === 'generation_submit') {
          guard = new FinalClickGuard(this.client, wal, command.executionId);
          guardConfig = await guard.start();
        }

        let activeRunId = runId;
        if (!activeRunId && prepared && profileId) {
          this.throwIfLeaseLost();
          await this.emit(wal, 'bridge_starting', {
            step: 'bridge_starting',
            operation_type: command.operationType,
          });
          wal.update({ bridgeStartAuthorized: true, phase: 'bridge_starting' });
          try {
            const started = await this.runtime.startWorkflow({
              name: prepared.name,
              graph: prepared.graph,
              inputsSchema: prepared.inputsSchema,
              profileId,
              inputs: guardConfig
                ? applyGuardInputs(prepared.inputs, guardConfig)
                : prepared.inputs,
            });
            activeRunId = started.id;
            this.activeRunId = started.id;
            wal.update({ bridgeRunId: started.id, phase: 'running' });
            this.onStep('running_generation_workflow', started.id);
            try {
              await this.emit(wal, 'bridge_run_started', {
                step: 'bridge_run_started',
                status: 'running',
                bridge_run_id: started.id,
                operation_type: command.operationType,
              });
            } catch (error) {
              this.logger.warn('Bridge run id 事件上报失败', {
                error: safeErrorMessage(error),
              });
            }
          } catch (error) {
            if (error instanceof ExecutionFailure) throw error;
            throw new ExecutionFailure(
              'result_unknown',
              `创建 JUNJIE 运行后连接中断，无法排除流程已经启动: ${safeErrorMessage(error)}`,
              'bridge_start_uncertain',
              { submission_attempted: null },
            );
          }
        }

        if (!activeRunId) {
          throw new ExecutionFailure(
            'retry',
            '未能恢复 JUNJIE run id，可在确认未启动后重试',
            'bridge_run_missing',
            { submission_attempted: false },
          );
        }
        run = await this.waitForRun(activeRunId, {
          runningStep: 'running_generation_workflow',
          operationLabel: '生成',
        });
      } catch (error) {
        executionError = error;
      }

      let generationResult = run
        ? parseGenerationResult(run.outputs.generation_result)
        : {};
      let artifacts: Array<LankunRunView['artifacts'][number] & { storage_key?: string }> = [];
      let video: JsonRecord | undefined;
      let taskIdentityError: '' | 'conflicting_task_ids' | 'external_task_id_mismatch' |
        'external_task_id_missing' = '';
      if (run && !this.leaseLostFailure) {
        generationResult = parseGenerationResult(run.outputs.generation_result);
        if (command.operationType !== 'generation_submit') {
          taskIdentityError = generationTaskIdentityError(command, generationResult);
          if (taskIdentityError) {
            executionError ??= new ExecutionFailure(
              'needs_attention',
              taskIdentityError === 'external_task_id_missing'
                ? '云端任务缺少外部任务 ID，已停止后续判断和视频回传'
                : '生成结果中的外部任务 ID 与云端任务不一致，已停止后续判断和视频回传',
              taskIdentityError === 'external_task_id_missing'
                ? 'generation_task_id_missing'
                : 'generation_task_identity_mismatch',
              { run_id: run.id, reason: taskIdentityError },
            );
          }
        }
        artifacts = await this.uploadGenerationArtifacts(command, run);
        if (command.operationType === 'generation_download' && !taskIdentityError &&
          !this.leaseLostFailure) {
          try {
            const videoArtifact = this.findGenerationVideo(run);
            if (videoArtifact) {
              const uploaded = await this.client.uploadGenerationVideo(
                command.executionId,
                videoArtifact.uri,
              );
              video = {
                storage_key: uploaded.storageKey,
                file_name: uploaded.fileName,
                size: uploaded.size,
                sha256: uploaded.sha256,
              };
            }
          } catch (error) {
            executionError ??= this.normalizeVideoError(error);
          }
        }
      }

      const submissionAssessment = command.operationType === 'generation_submit'
        ? assessGenerationSubmission(command, generationResult)
        : undefined;
      const confirmedSubmission = submissionAssessment?.confirmed === true;
      const explicit = explicitGenerationOutcome(generationResult);
      let failure: ExecutionFailure | undefined;
      let outcome: GenerationOutcome;

      if (confirmedSubmission) {
        outcome = 'succeeded';
        failure = undefined;
        executionError = undefined;
      } else if (executionError) {
        failure = executionError instanceof ExecutionFailure
          ? executionError
          : new ExecutionFailure(
            'retry',
            safeErrorMessage(executionError) || 'Agent 执行异常',
            'agent_execution_error',
            {},
          );
        outcome = failure.outcome === 'failed' ? 'needs_attention' : failure.outcome;
      } else if (!run) {
        failure = new ExecutionFailure(
          'retry',
          '未取得 Bridge 运行结果',
          'bridge_run_missing',
          {},
        );
        outcome = 'retry';
      } else if (run.status !== 'succeeded') {
        outcome = explicit && explicit !== 'succeeded' ? explicit : 'needs_attention';
        failure = new ExecutionFailure(
          outcome,
          `JUNJIE RPA ${run.status}: ${run.error || run.failure?.errorCode || '未知错误'}`,
          'generation_run_failed',
          {
            run_id: run.id,
            status: run.status,
            failure: run.failure,
          },
        );
      } else if (command.operationType === 'generation_submit' &&
        generationResult.submitted === false) {
        outcome = explicit && explicit !== 'succeeded' ? explicit : 'needs_attention';
        failure = this.failureFromGenerationResult(outcome, generationResult, run.id);
      } else if (command.operationType === 'generation_submit') {
        outcome = 'needs_attention';
        failure = new ExecutionFailure(
          'needs_attention',
          '生成提交结果缺少显式 submitted=false/true 或可靠的新任务证据，不能按成功处理',
          'generation_submission_unconfirmed',
          {
            run_id: run.id,
            submission_attempted: submissionAssessment?.possibleUnknown ? null : false,
            reason: submissionAssessment?.reason ?? 'missing_generation_result',
          },
        );
      } else if (command.operationType === 'generation_download' && !video) {
        outcome = explicit && explicit !== 'succeeded' ? explicit : 'needs_attention';
        failure = new ExecutionFailure(
          outcome,
          'generation_download 未找到可上传的下载视频 artifact',
          'generation_video_missing',
          { run_id: run.id },
        );
      } else {
        outcome = explicit ?? 'succeeded';
        if (outcome !== 'succeeded') {
          failure = this.failureFromGenerationResult(outcome, generationResult, run.id);
        }
      }

      if (!confirmedSubmission && command.operationType === 'generation_submit') {
        const definitiveRejection = generationResult.submitted === false &&
          generationResult.definitive_rejection === true &&
          submissionAssessment?.possibleUnknown === false;
        if (!definitiveRejection && (submissionAssessment?.possibleUnknown ||
          this.submissionMayHaveOccurred(command, wal, run, generationResult))) {
          outcome = 'result_unknown';
          failure = new ExecutionFailure(
            'result_unknown',
            '生成提交结果缺失、矛盾或缺少本次新任务证据，无法确认是否已创建生成任务；请先核对 TikTok，禁止盲目重提',
            'GENERATION_SUBMISSION_UNKNOWN',
            {
              run_id: run?.id ?? wal.bridgeRunId,
              submission_attempted: null,
              reason: submissionAssessment?.reason,
              external_generation_task_id: submissionAssessment?.taskId,
            },
          );
        } else if (!definitiveRejection && recovery && wal.bridgeRunId && outcome === 'retry') {
          outcome = 'result_unknown';
          failure = new ExecutionFailure(
            'result_unknown',
            '恢复生成提交运行时连接中断，无法排除提交结果未知；请先核对 Bridge 与 TikTok',
            'GENERATION_SUBMISSION_RECOVERY_UNKNOWN',
            { run_id: wal.bridgeRunId, submission_attempted: null },
          );
        }
      }

      if (this.leaseLostFailure) {
        outcome = 'result_unknown';
        failure = this.leaseLostFailure;
      }

      await this.completeGeneration(
        command,
        wal,
        run,
        generationResult,
        artifacts,
        video,
        outcome,
        failure,
      );
    } finally {
      this.stopHeartbeat();
      await guard?.stop().catch(() => undefined);
    }
  }

  private assertGenerationRecoverable(command: LankunCommand, wal: ExecutionWal): void {
    const state = wal.value;
    if (state.stateReadError) {
      throw new ExecutionFailure(
        'result_unknown',
        'Agent 本地执行状态损坏，无法排除生成提交或 Bridge 运行已启动；请先人工核对',
        'GENERATION_OUTCOME_UNKNOWN',
        { run_id: state.bridgeRunId },
      );
    }
    if (!state.bridgeRunId && (state.finalClickPermitGranted || command.submissionIntentAt)) {
      throw new ExecutionFailure(
        'result_unknown',
        '云端已记录生成提交意图，但本地缺少 Bridge run id；禁止重新创建提交任务',
        'GENERATION_SUBMISSION_UNKNOWN',
        { submission_attempted: null },
      );
    }
    if (state.bridgeStartAuthorized && !state.bridgeRunId) {
      throw new ExecutionFailure(
        'result_unknown',
        'Agent 在确认 Bridge run id 前重启，无法排除生成流程已经启动；请先核对 Bridge，禁止直接重发',
        'GENERATION_OUTCOME_UNKNOWN',
        { run_id: state.bridgeRunId, submission_attempted: null },
      );
    }
    if (state.walMissing && !state.bridgeRunId) {
      throw new ExecutionFailure(
        'result_unknown',
        '恢复时缺少本地执行 WAL，无法确认是否已经启动生成流程；请先人工核对',
        'GENERATION_OUTCOME_UNKNOWN',
        {},
      );
    }
    if (!state.bridgeRunId) {
      throw new ExecutionFailure(
        'retry',
        'Agent 在 Bridge run 创建前重启，可安全重新排队',
        'agent_restart_before_run',
        { submission_attempted: false },
      );
    }
  }

  private submissionMayHaveOccurred(
    command: LankunCommand,
    wal: ExecutionWal,
    run: LankunRunView | undefined,
    generationResult: JsonRecord,
  ): boolean {
    if (wal.value.finalClickPermitGranted || command.submissionIntentAt) return true;
    if (generationResult.submission_intent === true) return true;
    if (generationResult.submitted === true) return true;
    if (run?.outputs && Object.values(run.outputs).some((value) =>
      typeof value === 'string' && /"granted"\s*:\s*true/.test(value))) return true;
    const failureNodeId = run?.failure?.nodeId ?? '';
    if (failureNodeId && isRpaGraph(command.workflow.graph) &&
      failureAfterGenerationGuard(command.workflow.graph, failureNodeId)) return true;
    return false;
  }

  private failureFromGenerationResult(
    outcome: GenerationOutcome,
    result: JsonRecord,
    runId: string,
  ): ExecutionFailure {
    const failureOutcome: ExecutionOutcome = outcome === 'succeeded'
      ? 'needs_attention'
      : outcome;
    const error = asRecord(result.error);
    const details = asRecord(error.details);
    const code = text(error.code) || `generation_result_${failureOutcome}`;
    const message = text(error.message) || text(result.message) ||
      `generation_result 指示 ${outcome}`;
    return new ExecutionFailure(failureOutcome, message, code, { ...details, run_id: runId });
  }

  private async completeGeneration(
    command: LankunCommand,
    wal: ExecutionWal,
    run: LankunRunView | undefined,
    generationResult: JsonRecord,
    artifacts: Array<LankunRunView['artifacts'][number] & { storage_key?: string }>,
    video: JsonRecord | undefined,
    outcome: GenerationOutcome,
    failure?: ExecutionFailure,
  ): Promise<void> {
    const payload: JsonRecord = {
      outcome,
      step: text(run?.outputs.step) || command.operationType,
      bridge_run_id: run?.id || wal.bridgeRunId || command.bridgeRunId,
      generation_result: generationResult,
      artifacts,
    };
    if (video) payload.video = video;
    if (failure) {
      const details: JsonRecord = { ...failure.details };
      const bridgeRunId = run?.id || wal.bridgeRunId;
      if (bridgeRunId) details.run_id = bridgeRunId;
      if (wal.value.finalClickPermitGranted) details.submission_intent_granted = true;
      payload.error = { ...failure.toErrorPayload(), details };
    }
    this.logger.warn('Lankun generation 执行结束', {
      executionId: command.executionId,
      operationType: command.operationType,
      outcome,
      code: failure?.code,
    });
    await this.reportComplete(command.executionId, payload, wal);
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

  private async downloadGenerationImages(
    command: LankunCommand,
    wal: ExecutionWal,
  ): Promise<string[]> {
    const images = command.generation.images;
    if (images.length === 0) return [];
    this.onStep('download_images');
    try {
      await this.emit(wal, 'generation_images_download_started', {
        step: 'download_images',
        count: images.length,
      });
    } catch (error) {
      this.logger.warn('生成图片下载开始事件上报失败', {
        error: safeErrorMessage(error),
      });
    }

    const paths: string[] = [];
    const records: Array<JsonRecord> = [];
    for (const [index, image] of images.entries()) {
      this.throwIfLeaseLost();
      if (!image.downloadUrl) {
        throw new ExecutionFailure(
          'needs_attention',
          `第 ${index + 1} 张生成图片缺少下载地址`,
          'generation_image_missing',
          { asset_id: image.assetId, image_index: index, submission_attempted: false },
        );
      }
      const safeName = safeGenerationImageName(image.fileName, index);
      const destination = join(
        wal.directory,
        'images',
        `${String(index).padStart(2, '0')}-${safeName}`,
      );
      try {
        const downloaded = await this.client.downloadGenerationImage(
          image.downloadUrl,
          destination,
          image.sha256,
          image.fileSize,
        );
        paths.push(destination);
        records.push({
          asset_id: image.assetId,
          file_name: image.fileName,
          local_path: destination,
          expected_sha256: image.sha256,
          expected_size: image.fileSize,
          content_type: image.contentType,
          sha256: downloaded.sha256,
          size: downloaded.size,
        });
        wal.update({ generationImages: records, phase: 'downloading_images' });
      } catch (error) {
        if (error instanceof ExecutionFailure) throw error;
        const nonRetryable = isShadowEdgeError(error) && !error.retryable;
        throw new ExecutionFailure(
          nonRetryable ? 'needs_attention' : 'retry',
          `生成图片下载或校验失败: ${safeErrorMessage(error)}`,
          nonRetryable ? 'generation_image_invalid' : 'generation_image_download_failed',
          {
            asset_id: image.assetId,
            image_index: index,
            submission_attempted: false,
          },
        );
      }
    }
    this.throwIfLeaseLost();
    this.logger.info('生成图片已下载并记录 SHA256', {
      executionId: command.executionId,
      count: records.length,
    });
    try {
      await this.emit(wal, 'generation_images_downloaded', {
        step: 'download_images',
        images: records.map(({ local_path: _localPath, ...record }) => record),
      });
    } catch (error) {
      this.logger.warn('生成图片下载完成事件上报失败', {
        error: safeErrorMessage(error),
      });
    }
    return paths;
  }

  private async uploadGenerationArtifacts(
    command: LankunCommand,
    run: LankunRunView,
  ): Promise<Array<LankunRunView['artifacts'][number] & { storage_key?: string }>> {
    const excludeDownloads = command.operationType === 'generation_download';
    const artifacts: Array<LankunRunView['artifacts'][number] & { storage_key?: string }> =
      run.artifacts
      .filter((artifact) => !excludeDownloads || artifact.kind !== 'download')
      .map((artifact) => ({ ...artifact }));
    for (const artifact of artifacts) {
      if (this.leaseLostFailure) break;
      try {
        if (!existsSync(artifact.uri) || statSync(artifact.uri).size > 12 * 1024 * 1024) {
          continue;
        }
        const uploaded = await this.client.uploadArtifact(command.executionId, artifact.uri);
        if (uploaded.artifactKey) artifact.storage_key = uploaded.artifactKey;
      } catch (error) {
        this.logger.warn('generation 执行证据上传失败', {
          error: safeErrorMessage(error),
        });
      }
    }
    return artifacts;
  }

  private findGenerationVideo(
    run: LankunRunView,
  ): LankunRunView['artifacts'][number] | undefined {
    const candidates = run.artifacts.filter((artifact) => {
      if (artifact.kind !== 'download') return false;
      const name = basename(artifact.uri);
      return name === 'generated_video' || name.startsWith('generated_video-') ||
        name.startsWith('generated_video.');
    });
    if (candidates.length === 0) return undefined;
    if (candidates.length > 1) {
      throw new ExecutionFailure(
        'needs_attention',
        '本次运行产生了多个 generated_video artifact，拒绝猜测应回传哪一个',
        'generation_video_ambiguous',
        { artifact_count: candidates.length, run_id: run.id },
      );
    }
    const artifact = candidates[0]!;
    try {
      if (!existsSync(artifact.uri) || statSync(artifact.uri).size <= 0) return undefined;
    } catch {
      return undefined;
    }
    return artifact;
  }

  private normalizeVideoError(error: unknown): ExecutionFailure {
    if (error instanceof ExecutionFailure) return error;
    const nonRetryable = isShadowEdgeError(error) && !error.retryable;
    return new ExecutionFailure(
      nonRetryable ? 'needs_attention' : 'retry',
      `生成视频校验或上传失败: ${safeErrorMessage(error)}`,
      nonRetryable ? 'generation_video_invalid' : 'generation_video_upload_failed',
      {},
    );
  }

  private async waitForRun(
    runId: string,
    context?: { runningStep: string; operationLabel: string },
  ): Promise<LankunRunView> {
    this.activeRunId = runId;
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      this.throwIfLeaseLost();
      const run = await this.runtime.getRun(runId);
      this.throwIfLeaseLost();
      if (!run) {
        throw new ExecutionFailure(
          'result_unknown',
          `JUNJIE 重启后找不到原运行 ${runId}；请先核对浏览器和 TikTok，禁止直接重发`,
          'bridge_run_lost',
          { run_id: runId },
        );
      }
      this.onStep(
        run.status === 'running'
          ? context?.runningStep ?? 'running_publish_workflow'
          : run.status,
        runId,
      );
      if (TERMINAL.has(run.status)) return run;
      await delay(POLL_INTERVAL_MS);
    }
    throw new ExecutionFailure(
      'result_unknown',
      context
        ? `等待 JUNJIE ${context.operationLabel}结果超时，无法确认 Bridge 运行是否已结束`
        : '等待 JUNJIE 发布结果超时，无法确认是否已经发布',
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
      if (wal.value.generationImages !== undefined) wal.removeGenerationImages();
    }
  }

  private async emit(wal: ExecutionWal, type: string, payload: JsonRecord): Promise<void> {
    const event = wal.queueEvent(type, payload);
    await this.client.event(wal.value.executionId, event.clientEventId, type, payload);
    wal.markEventSent(event.clientEventId);
  }

  private startHeartbeat(executionId: string): void {
    this.stopHeartbeat();
    this.leaseLostFailure = undefined;
    this.activeRunId = '';
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatTick(executionId);
    }, 15_000);
    this.heartbeatTimer.unref?.();
  }

  private heartbeatTick(executionId: string): Promise<void> {
    if (this.heartbeatInFlight) return this.heartbeatInFlight;
    this.heartbeatInFlight = this.client.executionHeartbeat(executionId)
      .then((response) => {
        const reason = executionHeartbeatStopReason(response);
        if (reason) this.markLeaseLost(reason);
      })
      .catch((error: unknown) => {
        const reason = executionHeartbeatErrorReason(error);
        if (reason) {
          this.markLeaseLost(reason);
          return;
        }
        // 网络抖动、5xx、429 等仍按原有容错处理；只有明确失约/取消才停止。
        this.logger.warn('执行心跳上报失败', { error: safeErrorMessage(error) });
      })
      .finally(() => {
        this.heartbeatInFlight = undefined;
      });
    return this.heartbeatInFlight;
  }

  private markLeaseLost(reason: 'lease_lost' | 'cancelled'): void {
    if (this.leaseLostFailure) return;
    this.leaseLostFailure = new ExecutionFailure(
      'result_unknown',
      reason === 'cancelled'
        ? '云端已取消当前执行；已停止后续动作并保留结果未知状态，请先核对 TikTok'
        : '云端已明确当前执行失去租约或所有权；已停止后续动作，请先核对任务与 TikTok',
      reason === 'cancelled' ? 'execution_cancelled' : 'execution_lease_lost',
      { submission_attempted: null },
    );
    this.stopHeartbeat();
    if (this.activeRunId) {
      void this.runtime.cancelRun?.(this.activeRunId).catch((error: unknown) => {
        this.logger.warn('失约后取消 RPA run 失败', { error: safeErrorMessage(error) });
      });
    }
  }

  private throwIfLeaseLost(): void {
    if (this.leaseLostFailure) throw this.leaseLostFailure;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }
}

export function executionHeartbeatErrorReason(error: unknown): 'lease_lost' | 'cancelled' | '' {
  if (!(error instanceof ShadowEdgeError)) return '';
  const details = asRecord(error.details);
  const status = Number(details.status ?? 0);
  const serverCode = text(details.server_code).toLowerCase().replaceAll('-', '_');
  const message = error.message.toLowerCase();
  if (serverCode.includes('cancel') || serverCode.includes('canceled')) return 'cancelled';
  if (serverCode.includes('lease_lost') || serverCode.includes('lease_expired') ||
    serverCode.includes('not_owner') || serverCode.includes('execution_reassigned')) {
    return 'lease_lost';
  }
  // 只有明确指向 execution 本身不存在的 404 才能停止；通用 Not Found、
  // Profile/资产不存在以及网络错误均可能是暂时的接口/网关问题，不能误杀执行。
  if (status === 404 && isMissingExecutionError(serverCode, message)) return 'lease_lost';
  if (status !== 404 && status !== 409 && status !== 410) return '';
  if (/cancel(?:led|ed)?|取消/.test(message)) return 'cancelled';
  if (/lease|租约|not[ _-]?owner|ownership|reassign|重新领取|失约/.test(message)) {
    return 'lease_lost';
  }
  return '';
}

function isMissingExecutionError(serverCode: string, message: string): boolean {
  if (/(?:^|_)execution(?:_record)?_(?:not_found|missing|gone|deleted|does_not_exist)(?:_|$)/
    .test(serverCode)) {
    return true;
  }
  return /执行(?:记录)?(?:已经|已)?(?:不存在|未找到|被删除|已删除)/.test(message) ||
    /\bexecution(?:\s+record)?(?:\s+with\s+(?:id|execution_id)\s+['":\w-]+)?\s+(?:was\s+)?(?:not\s+found|does\s+not\s+exist|is\s+missing|is\s+gone|has\s+been\s+deleted)\b/.test(message) ||
    /\bno\s+execution(?:\s+record)?\s+(?:was\s+)?found\b/.test(message) ||
    /\b(?:unknown|missing)\s+execution(?:\s+id)?\b/.test(message);
}

export function commandJobSummary(command: unknown): {
  jobId?: string;
  region?: string;
  shopId?: string;
} {
  const data = asRecord(command);
  const job = asRecord(data.job);
  const generation = asRecord(data.generation);
  return {
    jobId: text(job.job_id) || text(data.generation_job_id) || undefined,
    region: text(job.region) || text(generation.region) || undefined,
    shopId: text(job.shop_id) || text(data.shop_id) || undefined,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeGenerationImageName(fileName: string, index: number): string {
  const base = basename(fileName.replace(/\\/g, '/'))
    .replace(/[^\w.-]/g, '_')
    .replace(/^\.+/, '')
    .slice(-120);
  return base && base !== '.' && base !== '..' ? base : `image-${index + 1}.jpg`;
}
