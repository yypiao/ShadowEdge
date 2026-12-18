/** Lankun 发布助手的桌面端契约；设备 Token 永远不会进入渲染进程。 */

export type LankunAgentPhase =
  | 'disabled'
  | 'unpaired'
  | 'starting'
  | 'idle'
  | 'busy'
  | 'offline'
  | 'unauthorized'
  | 'error';

export interface LankunAgentCurrentExecution {
  executionId: string;
  jobId?: string;
  region?: string;
  shopId?: string;
  step?: string;
  bridgeRunId?: string;
  startedAt?: string;
}

export interface LankunAgentStatus {
  enabled: boolean;
  paired: boolean;
  apiBase: string;
  deviceId: string;
  workspaceId: string;
  acceptingJobs: boolean;
  /** agent.json 无法解析；助手已安全回到关闭状态，避免影响 JUNJIE 其它功能。 */
  configurationError?: boolean;
  phase: LankunAgentPhase;
  message?: string;
  lastHeartbeatAt?: string;
  bridgeReachable?: boolean;
  bridgeProfileNames: string[];
  currentExecution?: LankunAgentCurrentExecution;
}

export interface LankunAgentEnrollInput {
  apiBase: string;
  code: string;
  deviceName?: string;
}

export interface LankunAgentEnabledInput {
  enabled: boolean;
}

export interface LankunAgentAcceptingInput {
  accepting: boolean;
}
