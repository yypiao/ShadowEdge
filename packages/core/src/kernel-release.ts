import type { ErrorPayload } from './errors.js';
import type { Platform } from './types.js';

export type KernelReleaseChannel = 'dev' | 'beta' | 'stable';

export type KernelReleaseSeverity = 'optional' | 'recommended' | 'critical';

export type KernelReleaseStatus = 'draft' | 'published' | 'paused' | 'revoked' | 'superseded';

/** 一个完整发布版本在指定平台上的不可变产物。 */
export interface KernelReleaseArtifact {
  platform: Platform;
  arch: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  downloadUrl: string;
}

/** Go 发布服务返回的内核版本；不包含任何本地文件系统路径。 */
export interface KernelReleaseInfo {
  releaseVersion: string;
  releaseCode: number;
  chromiumVersion: string;
  patchRevision: number;
  severity: KernelReleaseSeverity;
  releaseNotes: string;
  minAppVersion?: string;
  maxAppVersion?: string;
  publishedAt?: string;
  artifact: KernelReleaseArtifact;
}

export interface KernelUpdateCheckResult {
  release: KernelReleaseInfo | null;
  updateAvailable: boolean;
  checkedAt: string;
}

export interface KernelUpdateCheckInput {
  channel?: KernelReleaseChannel;
}

export interface KernelUpdateVersionInput {
  releaseVersion: string;
}

export type KernelUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'installed'
  | 'cancelled'
  | 'error';

/** 可跨 IPC 传输的更新状态；下载进度只包含字节数，不包含临时路径。 */
export interface KernelUpdateState {
  phase: KernelUpdatePhase;
  channel: KernelReleaseChannel;
  release?: KernelReleaseInfo;
  downloadedBytes: number;
  totalBytes?: number;
  checkedAt?: string;
  installedVersion?: string;
  canCancel: boolean;
  canRetry: boolean;
  /** 失败或取消后，界面应执行的恢复动作；避免把安装失败误当成重新下载。 */
  retryAction?: 'check' | 'download' | 'install';
  error?: ErrorPayload;
}
