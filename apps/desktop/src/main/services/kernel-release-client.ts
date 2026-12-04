import { ShadowEdgeError } from '@shadowedge/core';
import type {
  KernelReleaseArtifact,
  KernelReleaseChannel,
  KernelReleaseInfo,
  KernelReleaseSeverity,
  KernelUpdateCheckResult,
} from '@shadowedge/core';

export interface ReleaseAuthClient {
  authorized<T>(path: string, options: { query?: Record<string, string> }): Promise<T>;
  publicRequest<T>(path: string, options: { query?: Record<string, string> }): Promise<T>;
}

export class KernelReleaseClient {
  constructor(
    private readonly auth: ReleaseAuthClient,
    private readonly appVersion: string,
  ) {}

  async latest(channel: KernelReleaseChannel, currentVersion?: string): Promise<KernelUpdateCheckResult> {
    const query = this.query(channel, currentVersion);
    const value = channel === 'stable'
      ? await this.auth.publicRequest<unknown>('/v1/kernel/releases/latest', { query })
      : await this.auth.authorized<unknown>('/v1/kernel/releases/latest', { query });
    return parseCheckResult(value);
  }

  async exact(channel: KernelReleaseChannel, releaseVersion: string): Promise<KernelReleaseInfo> {
    const query = this.query(channel);
    const path = `/v1/kernel/releases/${encodeURIComponent(releaseVersion)}`;
    const value = channel === 'stable'
      ? await this.auth.publicRequest<unknown>(path, { query })
      : await this.auth.authorized<unknown>(path, { query });
    if (!isRecord(value) || !('release' in value)) {
      throw invalidReleaseResponse('发布服务缺少 release');
    }
    return parseRelease(value.release);
  }

  private query(channel: KernelReleaseChannel, currentVersion?: string): Record<string, string> {
    return {
      channel,
      platform: currentPlatform(),
      arch: process.arch,
      appVersion: this.appVersion,
      ...(currentVersion ? { currentVersion } : {}),
    };
  }
}

function currentPlatform(): string {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

function parseCheckResult(value: unknown): KernelUpdateCheckResult {
  if (!isRecord(value)) throw invalidReleaseResponse('更新清单不是对象');
  if (typeof value.checkedAt !== 'string' || typeof value.updateAvailable !== 'boolean') {
    throw invalidReleaseResponse('更新清单缺少 checkedAt/updateAvailable');
  }
  const release = value.release === null ? null : parseRelease(value.release);
  return { release, updateAvailable: value.updateAvailable, checkedAt: value.checkedAt };
}

function parseRelease(value: unknown): KernelReleaseInfo {
  if (!isRecord(value) || !isRecord(value.artifact)) throw invalidReleaseResponse('release/artifact 格式无效');
  const releaseVersion = requiredString(value, 'releaseVersion');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(releaseVersion)) {
    throw invalidReleaseResponse('releaseVersion 路径字符无效');
  }
  const releaseCode = value.releaseCode;
  if (typeof releaseCode !== 'number' || !Number.isSafeInteger(releaseCode) || releaseCode <= 0) {
    throw invalidReleaseResponse('releaseCode 无效');
  }
  const severity = requiredString(value, 'severity');
  if (severity !== 'optional' && severity !== 'recommended' && severity !== 'critical') {
    throw invalidReleaseResponse('severity 无效');
  }
  const artifact = parseArtifact(value.artifact);
  return {
    releaseVersion,
    releaseCode,
    chromiumVersion: requiredString(value, 'chromiumVersion'),
    patchRevision: optionalNumber(value, 'patchRevision') ?? 1,
    severity: severity as KernelReleaseSeverity,
    releaseNotes: typeof value.releaseNotes === 'string' ? value.releaseNotes : '',
    minAppVersion: optionalString(value, 'minAppVersion'),
    maxAppVersion: optionalString(value, 'maxAppVersion'),
    publishedAt: optionalString(value, 'publishedAt'),
    artifact,
  };
}

function parseArtifact(value: Record<string, unknown>): KernelReleaseArtifact {
  const platform = requiredString(value, 'platform');
  if (platform !== 'macos' && platform !== 'windows' && platform !== 'linux') {
    throw invalidReleaseResponse('artifact.platform 无效');
  }
  const sizeBytes = value.sizeBytes;
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw invalidReleaseResponse('artifact.sizeBytes 无效');
  }
  const sha256 = requiredString(value, 'sha256');
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw invalidReleaseResponse('artifact.sha256 无效');
  const downloadUrl = requiredString(value, 'downloadUrl');
  let parsed: URL;
  try { parsed = new URL(downloadUrl); }
  catch { throw invalidReleaseResponse('artifact.downloadUrl 无效'); }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    throw invalidReleaseResponse('artifact.downloadUrl 必须是不带凭据的 HTTP(S) 地址');
  }
  return {
    platform,
    arch: requiredString(value, 'arch'),
    fileName: requiredString(value, 'fileName'),
    sizeBytes,
    sha256,
    downloadUrl,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) throw invalidReleaseResponse(`${key} 缺失`);
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function invalidReleaseResponse(reason: string): ShadowEdgeError {
  return new ShadowEdgeError('E_KERNEL_UPDATE_UNAVAILABLE', `内核发布服务返回无效数据：${reason}`, {
    retryable: true,
  });
}
