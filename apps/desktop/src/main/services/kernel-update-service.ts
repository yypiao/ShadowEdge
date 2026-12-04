import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ShadowEdgeError,
  toErrorPayload,
  type KernelDistributionStatus,
  type KernelReleaseInfo,
  type KernelReleaseChannel,
  type KernelUpdateCheckResult,
  type KernelUpdateState,
} from '@shadowedge/core';

interface KernelUpdateServiceOptions {
  dataDir: string;
  releases: KernelReleaseDirectory;
  getCurrentVersion?: () => string | undefined;
  install: (archivePath: string) => KernelDistributionStatus | Promise<KernelDistributionStatus>;
  onStateChange?: (state: KernelUpdateState) => void;
}

export interface KernelReleaseDirectory {
  latest(channel: KernelReleaseChannel, currentVersion?: string): Promise<KernelUpdateCheckResult>;
  exact(channel: KernelReleaseChannel, releaseVersion: string): Promise<KernelReleaseInfo>;
}

export class KernelUpdateService {
  private readonly downloadsDir: string;
  private state: KernelUpdateState;
  private abortController?: AbortController;
  private pendingArchive?: string;

  constructor(private readonly options: KernelUpdateServiceOptions) {
    this.downloadsDir = join(options.dataDir, 'kernel-updates');
    this.state = {
      phase: 'idle', channel: 'stable', downloadedBytes: 0,
      canCancel: false, canRetry: false,
    };
  }

  getState(): KernelUpdateState {
    return { ...this.state };
  }

  async check(channel: KernelReleaseChannel = this.state.channel): Promise<KernelUpdateState> {
    if (this.state.phase === 'checking' || this.state.phase === 'downloading' || this.state.phase === 'installing') {
      return this.getState();
    }
    this.setState({
      phase: 'checking', channel, release: undefined, error: undefined,
      downloadedBytes: 0, totalBytes: undefined, canCancel: false, canRetry: false, retryAction: undefined,
    });
    try {
      const result = await this.options.releases.latest(channel, this.options.getCurrentVersion?.());
      if (!result.release || !result.updateAvailable) {
        this.setState({
          phase: 'up-to-date', release: result.release ?? undefined, checkedAt: result.checkedAt,
          canRetry: false, retryAction: undefined,
        });
      } else {
        this.setState({
          phase: 'available', release: result.release, checkedAt: result.checkedAt,
          totalBytes: result.release.artifact.sizeBytes, canRetry: false, retryAction: undefined,
        });
      }
    } catch (error) {
      this.fail(error, 'check');
    }
    return this.getState();
  }

  async download(releaseVersion: string): Promise<KernelUpdateState> {
    if (this.state.phase === 'downloading' || this.state.phase === 'installing') {
      return this.getState();
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(releaseVersion)) {
      return this.fail(new ShadowEdgeError('E_INVALID_INPUT', '内核版本格式无效'), 'check');
    }

    const controller = new AbortController();
    this.abortController = controller;
    this.setState({
      phase: 'downloading', error: undefined, downloadedBytes: 0,
      canCancel: true, canRetry: false, retryAction: undefined,
    });

    let release: KernelReleaseInfo;
    try {
      release = await this.options.releases.exact(this.state.channel, releaseVersion);
      this.setState({ release, totalBytes: release.artifact.sizeBytes });
      await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });
      await assertEnoughDiskSpace(this.downloadsDir, release.artifact.sizeBytes);

      const finalPath = join(this.downloadsDir, `${releaseVersion}.zip`);
      const partPath = `${finalPath}.part`;
      if (await fileMatches(finalPath, release.artifact.sizeBytes, release.artifact.sha256)) {
        this.pendingArchive = finalPath;
        this.markReady(release);
        return this.getState();
      }
      await rm(finalPath, { force: true });

      let start = await existingPartSize(partPath, release.artifact.sizeBytes);

      const headers: Record<string, string> = {};
      if (start > 0) headers.range = `bytes=${start}-`;
      const response = await fetch(release.artifact.downloadUrl, {
        headers, signal: controller.signal, redirect: 'follow',
      });
      if (!response.ok || (response.status !== 200 && response.status !== 206)) {
        throw new ShadowEdgeError(
          'E_KERNEL_UPDATE_DOWNLOAD_FAILED',
          `内核下载失败（HTTP ${response.status}），请重试`,
          { retryable: response.status >= 500 || response.status === 403 || response.status === 429 },
        );
      }
      if (response.status === 206) assertPartialResponse(response, start);
      const append = start > 0 && response.status === 206;
      if (!append) {
        start = 0;
      }

      const handle = await open(partPath, append ? 'a' : 'w', 0o600);
      let downloaded = start;
      let lastEmit = 0;
      try {
        const reader = response.body?.getReader();
        if (!reader) throw new ShadowEdgeError('E_KERNEL_UPDATE_DOWNLOAD_FAILED', '下载响应没有内容');
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          await handle.write(value);
          downloaded += value.byteLength;
          const now = Date.now();
          if (now - lastEmit > 200) {
            // 进度也必须通知渲染层；只更新主进程状态会让界面一直停在 0%。
            this.setState({ downloadedBytes: downloaded });
            lastEmit = now;
          }
        }
        await handle.sync();
      } finally {
        await handle.close();
      }

      if (downloaded !== release.artifact.sizeBytes) {
        throw new ShadowEdgeError(
          'E_KERNEL_UPDATE_DOWNLOAD_FAILED',
          `下载大小不一致：预期 ${release.artifact.sizeBytes}，实际 ${downloaded}`,
          { retryable: true },
        );
      }
      if (await hashFile(partPath) !== release.artifact.sha256) {
        await rm(partPath, { force: true });
        throw new ShadowEdgeError('E_KERNEL_UPDATE_HASH_MISMATCH', '内核包 SHA-256 校验失败，请重新下载', {
          retryable: true,
        });
      }
      await rename(partPath, finalPath);
      this.pendingArchive = finalPath;
      this.markReady(release);
    } catch (error) {
      if (controller.signal.aborted) {
        this.setState({
          phase: 'cancelled', canCancel: false, canRetry: true, retryAction: 'download',
          error: undefined,
        });
      } else {
        this.fail(normalizeDownloadError(error), 'download');
      }
    } finally {
      if (this.abortController === controller) this.abortController = undefined;
    }
    return this.getState();
  }

  cancel(): KernelUpdateState {
    if (this.state.phase !== 'downloading') return this.getState();
    this.abortController?.abort();
    // 保持 downloading 直到 fetch/文件句柄真正结束，防止旧写入与新下载并发。
    this.setState({ canCancel: false });
    return this.getState();
  }

  async installPending(): Promise<KernelUpdateState> {
    if (this.state.phase === 'installing') return this.getState();
    const canRetryInstall = this.state.phase === 'error' && this.state.retryAction === 'install';
    if ((this.state.phase !== 'ready' && !canRetryInstall) || !this.pendingArchive || !this.state.release) {
      return this.fail(
        new ShadowEdgeError('E_KERNEL_PACKAGE_INVALID', '没有已完成校验、等待安装的内核包'),
        'check',
      );
    }
    const archive = this.pendingArchive;
    const release = this.state.release;
    this.setState({ phase: 'installing', error: undefined, canRetry: false, retryAction: undefined });
    // 让“正在验签安装”状态先渲染，再执行同步解压和逐文件哈希。
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      if (!await fileMatches(archive, release.artifact.sizeBytes, release.artifact.sha256)) {
        await rm(archive, { force: true });
        this.pendingArchive = undefined;
        throw new ShadowEdgeError(
          'E_KERNEL_UPDATE_HASH_MISMATCH',
          '待安装内核包已损坏或被修改，请重新下载',
          { retryable: true },
        );
      }
      const status = await this.options.install(archive);
      await rm(archive, { force: true });
      this.pendingArchive = undefined;
      this.setState({
        phase: 'installed', installedVersion: status.activeVersion ?? release.releaseVersion,
        canRetry: false, retryAction: undefined,
      });
    } catch (error) {
      const payload = toErrorPayload(error);
      const packageRejected = payload.code === 'E_KERNEL_UPDATE_HASH_MISMATCH' ||
        payload.code === 'E_KERNEL_PACKAGE_INVALID' || payload.code === 'E_KERNEL_SIGNATURE_INVALID';
      if (packageRejected) {
        await rm(archive, { force: true }).catch(() => undefined);
        if (this.pendingArchive === archive) this.pendingArchive = undefined;
      }
      this.fail(error, packageRejected ? 'download' : 'install');
    }
    return this.getState();
  }

  dispose(): void {
    this.abortController?.abort();
  }

  private markReady(release: KernelReleaseInfo): void {
    this.setState({
      phase: 'ready', release, downloadedBytes: release.artifact.sizeBytes,
      totalBytes: release.artifact.sizeBytes, canCancel: false, canRetry: false,
    });
  }

  private fail(error: unknown, retryAction: NonNullable<KernelUpdateState['retryAction']>): KernelUpdateState {
    const payload = toErrorPayload(error);
    this.setState({
      phase: 'error', error: payload, canCancel: false,
      canRetry: payload.code !== 'E_AUTH_REQUIRED' && payload.code !== 'E_PERMISSION_DENIED' &&
        payload.code !== 'E_KERNEL_UPDATE_INCOMPATIBLE' && payload.code !== 'E_KERNEL_RELEASE_REVOKED',
      retryAction,
    });
    return this.getState();
  }

  private setState(patch: Partial<KernelUpdateState>, notify = true): void {
    this.state = { ...this.state, ...patch };
    if (notify) this.options.onStateChange?.(this.getState());
  }
}

async function existingPartSize(path: string, expected: number): Promise<number> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size >= expected) {
      await rm(path, { force: true });
      return 0;
    }
    return info.size;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return 0;
    throw error;
  }
}

function assertPartialResponse(response: Response, requestedStart: number): void {
  const range = response.headers.get('content-range');
  if (!range) {
    throw new ShadowEdgeError('E_KERNEL_UPDATE_DOWNLOAD_FAILED', '下载服务器缺少断点续传范围，请重试', {
      retryable: true,
    });
  }
  const match = range.match(/^bytes (\d+)-(\d+)\/(?:\d+|\*)$/);
  if (!match || Number(match[1]) !== requestedStart || Number(match[2]) < requestedStart) {
    throw new ShadowEdgeError('E_KERNEL_UPDATE_DOWNLOAD_FAILED', '下载服务器返回的续传范围不正确，请重试', {
      retryable: true,
    });
  }
}

async function fileMatches(path: string, expectedSize: number, expectedHash: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size !== expectedSize) return false;
    return await hashFile(path) === expectedHash;
  } catch {
    return false;
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function assertEnoughDiskSpace(directory: string, packageBytes: number): Promise<void> {
  try {
    const info = await statfs(directory);
    const available = Number(info.bavail) * Number(info.bsize);
    const required = Math.max(packageBytes * 3, 512 * 1024 * 1024);
    if (available > 0 && available < required) {
      throw new ShadowEdgeError('E_KERNEL_UPDATE_DISK_SPACE', '磁盘空间不足，请清理后重试', {
        details: { requiredBytes: required, availableBytes: available },
      });
    }
  } catch (error) {
    if (error instanceof ShadowEdgeError) throw error;
    // 某些文件系统不返回 statfs；实际写入时仍会捕获 ENOSPC，不能因预检接口失败阻止下载。
  }
}

function normalizeDownloadError(error: unknown): unknown {
  if (error instanceof ShadowEdgeError) {
    if (isErrno(error.cause, 'ENOSPC')) {
      return new ShadowEdgeError('E_KERNEL_UPDATE_DISK_SPACE', '磁盘空间不足，请清理后重试', { cause: error });
    }
    return error;
  }
  if (isErrno(error, 'ENOSPC')) {
    return new ShadowEdgeError('E_KERNEL_UPDATE_DISK_SPACE', '磁盘空间不足，请清理后重试', { cause: error });
  }
  return new ShadowEdgeError('E_KERNEL_UPDATE_DOWNLOAD_FAILED', '内核下载失败，请检查网络后重试', {
    retryable: true, cause: error,
  });
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
