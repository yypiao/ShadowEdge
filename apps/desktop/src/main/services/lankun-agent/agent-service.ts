import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import type {
  LankunAgentCurrentExecution,
  LankunAgentStatus,
  Logger,
} from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import type { SecureJsonStore } from '../secure-store.js';
import { DeviceApiClient } from './api-client.js';
import { AgentConfigStore } from './config.js';
import { ExecutionRunner, commandJobSummary, type LankunRuntime } from './execution.js';
import {
  AGENT_CAPABILITIES,
  AGENT_VERSION,
  isRecord,
  parseCommand,
  parseHeartbeat,
  safeErrorMessage,
  text,
  type JsonRecord,
} from './protocol.js';
import { ExecutionWal, listExecutionDirectories } from './wal.js';

interface StoredDeviceToken {
  token: string;
}

export interface LankunAgentServiceOptions {
  dataDir: string;
  runtime: LankunRuntime;
  tokenStore: SecureJsonStore;
  logger: Logger;
  emitStatus: (status: LankunAgentStatus) => void;
  fetchImpl?: typeof fetch;
  pollIntervalSec?: number;
}

export class LankunAgentService {
  private readonly configStore: AgentConfigStore;
  private readonly executionRoot: string;
  private readonly runtime: LankunRuntime;
  private readonly tokenStore: SecureJsonStore;
  private readonly logger: Logger;
  private readonly emitStatus: (status: LankunAgentStatus) => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly pollIntervalMs: number;
  private token = '';
  private phase: LankunAgentStatus['phase'] = 'disabled';
  private message = '';
  private lastHeartbeatAt?: string;
  private bridgeReachable?: boolean;
  private bridgeProfileNames: string[] = [];
  private currentExecution?: LankunAgentCurrentExecution;
  private loopRunning = false;
  private loopTask?: Promise<void>;
  private stopRequested = true;
  private unbinding = false;
  private wake?: () => void;

  constructor(options: LankunAgentServiceOptions) {
    this.configStore = new AgentConfigStore(options.dataDir);
    this.executionRoot = join(options.dataDir, 'lankun-agent', 'executions');
    this.runtime = options.runtime;
    this.tokenStore = options.tokenStore;
    this.logger = options.logger.child({ component: 'lankun-agent' });
    this.emitStatus = options.emitStatus;
    this.fetchImpl = options.fetchImpl;
    this.pollIntervalMs = Math.max(2, options.pollIntervalSec ?? 8) * 1000;
    const stored = this.tokenStore.read<StoredDeviceToken>('device-token', validateToken);
    this.token = stored?.token ?? '';
    this.refreshPhase();
  }

  getStatus(): LankunAgentStatus {
    const config = this.configStore.value;
    const paired = Boolean(config.deviceId && this.token);
    return {
      enabled: config.enabled,
      paired,
      apiBase: config.apiBase,
      deviceId: config.deviceId,
      workspaceId: config.workspaceId,
      acceptingJobs: config.acceptingJobs,
      configurationError: this.configStore.configurationError,
      phase: config.enabled && !paired ? 'unpaired' : this.phase,
      message: this.message || (this.configStore.configurationError
        ? '助手配置文件已损坏，已安全关闭；请重新开启并配对'
        : undefined),
      lastHeartbeatAt: this.lastHeartbeatAt,
      bridgeReachable: this.bridgeReachable,
      bridgeProfileNames: [...this.bridgeProfileNames],
      currentExecution: this.currentExecution ? { ...this.currentExecution } : undefined,
    };
  }

  async setEnabled(enabled: boolean): Promise<LankunAgentStatus> {
    const config = this.configStore.update({ enabled });
    if (!enabled) {
      this.stopRequested = true;
      this.wake?.();
      this.message = this.currentExecution
        ? '将在当前任务结束后停止接收新任务'
        : '已停止接收新任务';
      if (!this.currentExecution) this.phase = 'disabled';
      if (config.deviceId && this.token) {
        void this.client()?.setAcceptingJobs(false).catch((error: unknown) => {
          this.logger.warn('关闭助手时暂停云端领取失败', { error: safeErrorMessage(error) });
        });
      }
    } else {
      this.message = '';
      this.unbinding = false;
      this.refreshPhase();
      this.start();
    }
    this.publish();
    return this.getStatus();
  }

  async enroll(input: {
    apiBase: string;
    code: string;
    deviceName?: string;
  }): Promise<LankunAgentStatus> {
    const config = this.configStore.value;
    if (!config.enabled) {
      throw new ShadowEdgeError('E_LANKUN_AGENT_DISABLED', '请先开启 Lankun 发布助手');
    }
    const code = input.code.trim();
    if (code.length < 8) {
      throw new ShadowEdgeError('E_INVALID_INPUT', '请输入页面生成的完整配对码');
    }
    const result = await DeviceApiClient.enroll(
      input.apiBase,
      code,
      input.deviceName?.trim() || hostname(),
      this.fetchImpl,
    );
    this.token = result.deviceToken;
    this.tokenStore.write('device-token', { token: result.deviceToken });
    this.configStore.update({
      apiBase: input.apiBase.trim().replace(/\/+$/, ''),
      deviceId: result.deviceId,
      workspaceId: result.workspaceId,
      acceptingJobs: true,
    });
    this.phase = 'idle';
    this.message = '';
    this.start();
    this.publish();
    return this.getStatus();
  }

  async setAcceptingJobs(accepting: boolean): Promise<LankunAgentStatus> {
    if (!this.configStore.value.enabled) {
      throw new ShadowEdgeError('E_LANKUN_AGENT_DISABLED', 'Lankun 发布助手尚未开启');
    }
    const client = this.requireClient();
    await client.setAcceptingJobs(accepting);
    this.configStore.update({ acceptingJobs: accepting });
    this.message = accepting ? '' : '已暂停领取新任务；当前任务会继续完成';
    if (accepting) this.start();
    else this.wake?.();
    this.publish();
    return this.getStatus();
  }

  async unbind(): Promise<LankunAgentStatus> {
    if (this.currentExecution) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '当前任务尚未结束，请先暂停领取并等待任务结束后再清除配对',
      );
    }
    this.unbinding = true;
    this.stopRequested = true;
    this.wake?.();
    const activeLoop = this.loopTask;
    if (activeLoop) await activeLoop;
    if (this.currentExecution) {
      this.unbinding = false;
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '正在恢复或领取任务，请等待当前任务状态明确后再清除配对',
      );
    }
    this.tokenStore.delete('device-token');
    this.token = '';
    this.currentExecution = undefined;
    this.lastHeartbeatAt = undefined;
    this.configStore.update({
      enabled: false,
      deviceId: '',
      workspaceId: '',
      acceptingJobs: true,
    });
    this.phase = 'disabled';
    this.message = '';
    this.unbinding = false;
    this.publish();
    return this.getStatus();
  }

  start(): void {
    const config = this.configStore.value;
    if (!config.enabled || !config.deviceId || !this.token || this.loopRunning || this.unbinding) return;
    this.stopRequested = false;
    this.phase = 'starting';
    this.publish();
    const task = this.loop();
    this.loopTask = task;
    void task.finally(() => {
      if (this.loopTask === task) this.loopTask = undefined;
    });
  }

  stop(): void {
    this.stopRequested = true;
    this.wake?.();
  }

  private async loop(): Promise<void> {
    if (this.loopRunning) return;
    this.loopRunning = true;
    try {
      while (!this.stopRequested) {
        try {
          const recovered = await this.recoverPending();
          if (!recovered && !this.stopRequested) {
            await this.heartbeatAndMaybeClaim();
          }
          if (!this.stopRequested) await this.sleep(this.pollIntervalMs);
        } catch (error) {
          if (isUnauthorized(error)) {
            this.phase = 'unauthorized';
            this.message = '设备配对已被撤销或失效，请重新配对';
            this.stopRequested = true;
            this.publish();
            break;
          }
          this.phase = isUnavailable(error) ? 'offline' : 'error';
          this.message = safeErrorMessage(error);
          this.publish();
          this.logger.warn('Lankun Agent 循环异常', { error: this.message });
          if (!this.stopRequested) await this.sleep(this.pollIntervalMs);
        }
      }
    } finally {
      this.loopRunning = false;
      if (this.stopRequested && !this.currentExecution && this.phase !== 'unauthorized') {
        this.phase = this.configStore.value.enabled ? 'idle' : 'disabled';
      }
      this.publish();
      if (!this.stopRequested && !this.unbinding && this.configStore.value.enabled &&
        this.configStore.value.deviceId && this.token) {
        this.start();
      }
    }
  }

  private async recoverPending(): Promise<boolean> {
    const directories = listExecutionDirectories(this.executionRoot);
    for (const directory of directories) {
      if (this.unbinding) return false;
      let wal: ExecutionWal;
      try {
        wal = ExecutionWal.load(directory, basename(directory), true);
      } catch {
        continue;
      }
      if (wal.value.completeAcked) continue;
      const complete = wal.loadComplete();
      if (complete) {
        await this.reportStoredComplete(wal, complete);
        return true;
      }
      let command: unknown;
      try {
        command = wal.loadCommand();
      } catch (error) {
        throw new ShadowEdgeError(
          'E_LANKUN_AGENT_STATE_INVALID',
          `执行命令文件损坏，已停止领取新任务: ${safeErrorMessage(error)}`,
        );
      }
      if (command === undefined) continue;
      const parsed = parseCommand(command);
      for (const event of wal.pendingEvents) {
        try {
          await this.requireClient().event(
            parsed.executionId,
            event.clientEventId,
            event.type,
            event.payload,
          );
          wal.markEventSent(event.clientEventId);
        } catch (error) {
          if (isUnauthorized(error)) throw error;
          this.logger.warn('补报执行事件失败', { error: safeErrorMessage(error) });
        }
      }
      if (this.unbinding) return false;
      this.setCurrentFromCommand(command, parsed.executionId, wal.bridgeRunId);
      const runner = this.createRunner();
      try {
        await runner.run(command, wal, true);
      } finally {
        this.currentExecution = undefined;
        this.publish();
      }
      return true;
    }
    return false;
  }

  private async heartbeatAndMaybeClaim(): Promise<void> {
    const client = this.requireClient();
    let reachable = false;
    let names: string[] = [];
    try {
      const profiles = await this.runtime.listProfiles();
      reachable = true;
      names = profiles.map((profile) => profile.name).filter(Boolean);
    } catch {
      // 云端仍应收到 bridge_reachable=false，便于页面提示。
    }
    this.bridgeReachable = reachable;
    this.bridgeProfileNames = names;
    const response = parseHeartbeat(await client.heartbeat({
      agent_version: AGENT_VERSION,
      bridge_version: '1.0.0',
      bridge_reachable: reachable,
      bridge_profile_names: names,
      capabilities: AGENT_CAPABILITIES,
    }));
    this.lastHeartbeatAt = new Date().toISOString();
    this.configStore.update({ acceptingJobs: response.acceptingJobs });

    if (response.currentExecutionId) {
      const directory = join(this.executionRoot, response.currentExecutionId);
      const wal = ExecutionWal.load(directory, response.currentExecutionId, true);
      if (wal.value.completeAcked) return;
      let command: unknown;
      try {
        command = wal.loadCommand();
      } catch {
        throw new ShadowEdgeError(
          'E_LANKUN_AGENT_STATE_INVALID',
          '当前任务的本地命令损坏，已停止领取新任务并等待人工核对',
        );
      }
      if (command === undefined) {
        command = await client.recovery(response.currentExecutionId);
        wal.saveCommand(command);
      }
      const parsed = parseCommand(command);
      this.setCurrentFromCommand(command, parsed.executionId, wal.bridgeRunId);
      try {
        await this.createRunner().run(command, wal, true);
      } finally {
        this.currentExecution = undefined;
      }
      return;
    }

    if (!this.configStore.value.acceptingJobs || this.stopRequested) {
      this.phase = 'idle';
      this.message = this.configStore.value.acceptingJobs ? '' : '已暂停领取新任务';
      this.publish();
      return;
    }

    const claimed = await client.claim();
    if (this.unbinding) {
      // claim 可能已在云端成功，但本机尚未创建 run。此处只报告可安全重试，
      // 绝不能在用户清除配对后继续启动浏览器或执行发布。
      if (claimed !== undefined) await this.abandonClaimedOnUnbind(client, claimed);
      return;
    }
    if (claimed === undefined) {
      this.phase = 'idle';
      this.message = '';
      this.publish();
      return;
    }
    const command = parseCommand(claimed);
    const wal = ExecutionWal.create(this.executionRoot, command.executionId);
    wal.saveCommand(claimed);
    this.setCurrentFromCommand(claimed, command.executionId, '');
    this.phase = 'busy';
    this.publish();
    try {
      await this.createRunner().run(claimed, wal, false);
    } finally {
      this.currentExecution = undefined;
      this.phase = 'idle';
      this.publish();
    }
  }

  private createRunner(): ExecutionRunner {
    return new ExecutionRunner(
      this.requireClient(),
      this.runtime,
      this.logger,
      (step, runId) => {
        if (this.currentExecution) {
          this.currentExecution.step = step;
          if (runId) this.currentExecution.bridgeRunId = runId;
          this.publish();
        }
      },
    );
  }

  private async abandonClaimedOnUnbind(
    client: DeviceApiClient,
    claimed: unknown,
  ): Promise<void> {
    try {
      const command = parseCommand(claimed);
      await client.complete(command.executionId, {
        outcome: 'retry',
        step: 'retry_wait',
        error: {
          code: 'agent_unbound_before_start',
          message: '用户在 Bridge 启动前清除了本机配对，未执行发布流程',
          retryable: true,
          details: { publish_clicked: false },
        },
      });
    } catch (error) {
      // 没有启动 Bridge，云端租约到期后仍可安全重领；不能因此阻止用户清除本机 Token。
      this.logger.warn('清除配对时归还已领取任务失败', { error: safeErrorMessage(error) });
    }
  }

  private setCurrentFromCommand(command: unknown, executionId: string, runId: string): void {
    const summary = commandJobSummary(command);
    const operationType = parseCommand(command).operationType;
    this.currentExecution = {
      executionId,
      ...summary,
      bridgeRunId: runId || undefined,
      step: operationType === 'publish' ? undefined : operationType,
      startedAt: new Date().toISOString(),
    };
    this.phase = 'busy';
    this.message = '';
    this.publish();
  }

  private async reportStoredComplete(wal: ExecutionWal, payload: JsonRecord): Promise<void> {
    const executionId = text(payload.execution_id) || wal.value.executionId;
    await this.requireClient().complete(executionId, payload);
    wal.update({ completeAcked: true, phase: 'completed' });
    const outcome = text(payload.outcome);
    if (outcome !== 'result_unknown') {
      wal.removeDownloadedVideo();
      if (wal.value.generationImages !== undefined) wal.removeGenerationImages();
    }
  }

  private requireClient(): DeviceApiClient {
    const config = this.configStore.value;
    if (!config.deviceId || !this.token) {
      throw new ShadowEdgeError('E_LANKUN_AGENT_NOT_PAIRED', '请先配对这台电脑');
    }
    return this.client() as DeviceApiClient;
  }

  private client(): DeviceApiClient | undefined {
    const config = this.configStore.value;
    if (!this.token) return undefined;
    return new DeviceApiClient({
      apiBase: config.apiBase,
      deviceToken: this.token,
      fetchImpl: this.fetchImpl,
    });
  }

  private refreshPhase(): void {
    const config = this.configStore.value;
    if (!config.enabled) this.phase = 'disabled';
    else if (!config.deviceId || !this.token) this.phase = 'unpaired';
    else this.phase = 'idle';
  }

  private publish(): void {
    this.emitStatus(this.getStatus());
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = undefined;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }
}

function validateToken(value: unknown): StoredDeviceToken {
  if (!isRecord(value) || typeof value.token !== 'string' || !value.token) return { token: '' };
  return { token: value.token };
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ShadowEdgeError && error.code === 'E_LANKUN_AGENT_UNAUTHORIZED';
}

function isUnavailable(error: unknown): boolean {
  return error instanceof ShadowEdgeError &&
    error.code === 'E_LANKUN_AGENT_API_UNAVAILABLE';
}
