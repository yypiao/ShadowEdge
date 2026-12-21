import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { ShadowEdgeError } from '@shadowedge/core';
import {
  AGENT_CAPABILITIES,
  AGENT_VERSION,
  asRecord,
  parseEnrollment,
  type JsonRecord,
} from './protocol.js';

const DEVICE_PREFIX = '/api/tiktok/device/v1/';
export const MAX_GENERATION_VIDEO_BYTES = 500 * 1024 * 1024;

export interface DeviceApiOptions {
  apiBase: string;
  deviceToken?: string;
  fetchImpl?: typeof fetch;
}

export class DeviceApiClient {
  private readonly apiBase: string;
  private readonly deviceToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DeviceApiOptions) {
    this.apiBase = normalizeApiBase(options.apiBase);
    this.deviceToken = options.deviceToken ?? '';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  static async enroll(
    apiBase: string,
    code: string,
    deviceName: string,
    fetchImpl?: typeof fetch,
  ) {
    const client = new DeviceApiClient({ apiBase, fetchImpl });
    const response = await client.request('POST', 'enroll', {
      code,
      device_name: deviceName,
      agent_version: AGENT_VERSION,
      capabilities: AGENT_CAPABILITIES,
      bound_profile_ids: [],
    });
    return parseEnrollment(response);
  }

  heartbeat(payload: JsonRecord): Promise<unknown> {
    return this.request('POST', 'heartbeat', payload);
  }

  claim(): Promise<unknown | undefined> {
    return this.request('POST', 'executions/claim', {
      agent_version: AGENT_VERSION,
      wait_seconds: 0,
    }, true);
  }

  executionHeartbeat(executionId: string): Promise<unknown> {
    return this.request('POST', `executions/${encodeURIComponent(executionId)}/heartbeat`);
  }

  recovery(executionId: string): Promise<unknown> {
    return this.request('GET', `executions/${encodeURIComponent(executionId)}/recovery`);
  }

  finalClickIntent(executionId: string): Promise<unknown> {
    return this.request('POST', `executions/${encodeURIComponent(executionId)}/final-click-intent`, {});
  }

  event(
    executionId: string,
    clientEventId: string,
    type: string,
    payload: JsonRecord = {},
  ): Promise<unknown> {
    return this.request('POST', `executions/${encodeURIComponent(executionId)}/events`, {
      client_event_id: clientEventId,
      type,
      payload,
    });
  }

  complete(executionId: string, payload: JsonRecord): Promise<unknown> {
    return this.request('POST', `executions/${encodeURIComponent(executionId)}/complete`, payload);
  }

  setAcceptingJobs(accepting: boolean): Promise<unknown> {
    return this.request('POST', 'preferences', { accepting_jobs: accepting });
  }

  async downloadAsset(
    downloadPath: string,
    destination: string,
    expectedSize: number,
    expectedSha256: string,
  ): Promise<void> {
    // 保持 publish 原有的校验顺序：先确认下载地址属于设备接口，再要求视频哈希。
    safeDevicePath(downloadPath);
    if (!expectedSha256) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '任务缺少视频 SHA256，已在下载前停止',
        { retryable: false },
      );
    }
    await this.downloadDeviceFile(downloadPath, destination, {
      expectedSize,
      expectedSha256,
      label: '视频',
    });
  }

  async downloadGenerationImage(
    downloadPath: string,
    destination: string,
    expectedSha256: string,
    expectedSize: number,
  ): Promise<{ sha256: string; size: number }> {
    if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '生成图片缺少有效的 SHA256，已在下载前停止',
        { retryable: false },
      );
    }
    return this.downloadDeviceFile(downloadPath, destination, {
      expectedSize,
      expectedSha256,
      label: '图片',
    });
  }

  private async downloadDeviceFile(
    downloadPath: string,
    destination: string,
    options: { expectedSize: number; expectedSha256: string; label: string },
  ): Promise<{ sha256: string; size: number }> {
    const path = safeDevicePath(downloadPath);
    const response = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: 'GET',
      headers: this.headers(false),
      signal: AbortSignal.timeout(30 * 60_000),
    });
    if (!response.ok || !response.body) {
      throw apiError(response.status, `${options.label}下载失败 (HTTP ${response.status})`);
    }
    const temporary = `${destination}.part`;
    rmSync(temporary, { force: true });
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const hash = createHash('sha256');
    let size = 0;
    async function* readChunks(body: ReadableStream<Uint8Array>) {
      const reader = body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        if (!value) continue;
        const buffer = Buffer.from(value);
        size += buffer.length;
        hash.update(buffer);
        yield buffer;
      }
    }
    try {
      await pipeline(
        Readable.from(readChunks(response.body)),
        createWriteStream(temporary, { mode: 0o600 }),
      );
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    const actualSha256 = hash.digest('hex');
    if (options.expectedSha256 &&
      actualSha256.toLowerCase() !== options.expectedSha256.toLowerCase()) {
      rmSync(temporary, { force: true });
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        `${options.label} SHA256 与任务快照不一致`,
        { retryable: false },
      );
    }
    if (options.expectedSize && size !== options.expectedSize) {
      rmSync(temporary, { force: true });
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        `${options.label}大小与任务快照不一致`,
        { retryable: false },
      );
    }
    renameSync(temporary, destination);
    return { sha256: actualSha256, size };
  }

  async uploadArtifact(executionId: string, path: string): Promise<{ artifactKey: string }> {
    const bytes = await import('node:fs/promises').then((fs) => fs.readFile(path));
    const form = new FormData();
    form.append('file', new Blob([bytes]), basename(path));
    const response = await this.fetchImpl(
      `${this.apiBase}${DEVICE_PREFIX}executions/${encodeURIComponent(executionId)}/artifacts`,
      { method: 'POST', headers: this.headers(false), body: form },
    );
    if (!response.ok) throw apiError(response.status, '执行证据上传失败');
    const value = await response.json() as unknown;
    const key = typeof value === 'object' && value !== null &&
      'artifact_key' in value && typeof value.artifact_key === 'string'
      ? value.artifact_key
      : '';
    return { artifactKey: key };
  }

  async uploadGenerationVideo(
    executionId: string,
    path: string,
  ): Promise<{ storageKey: string; fileName: string; size: number; sha256: string }> {
    const stat = statSync(path);
    assertGenerationVideoSize(stat.size);
    const bytes = await import('node:fs/promises').then((fs) => fs.readFile(path));
    if (bytes.length !== stat.size) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '生成视频在读取期间发生变化，已停止上传',
        { retryable: false },
      );
    }
    if (!hasGenerationVideoMagic(bytes)) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '下载产物不是可识别的 MP4/MOV/WebM/MKV/AVI 视频，已停止回传',
        { retryable: false },
      );
    }
    const localSha256 = createHash('sha256').update(bytes).digest('hex');
    const fileName = basename(path);
    const form = new FormData();
    form.append('file', new Blob([bytes]), fileName);
    const response = await this.fetchImpl(
      `${this.apiBase}${DEVICE_PREFIX}executions/${encodeURIComponent(executionId)}/generation-video`,
      {
        method: 'POST',
        headers: this.headers(false),
        body: form,
        signal: AbortSignal.timeout(30 * 60_000),
      },
    );
    if (!response.ok) throw apiError(response.status, '生成视频上传失败');
    const value = await response.json() as unknown;
    const record = asRecord(value);
    const video = asRecord(record.video);
    const source = Object.keys(video).length > 0 ? video : record;
    const storageKey = typeof source.storage_key === 'string' ? source.storage_key : '';
    if (!storageKey) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '生成视频上传响应缺少 storage_key',
        { retryable: true },
      );
    }
    const responseSize = typeof source.size === 'number' && Number.isFinite(source.size)
      ? source.size
      : bytes.length;
    if (responseSize !== bytes.length) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '服务端确认的生成视频大小与本地文件不一致',
        { retryable: false },
      );
    }
    const responseSha256 = typeof source.sha256 === 'string' ? source.sha256 : '';
    if (responseSha256 && responseSha256.toLowerCase() !== localSha256) {
      throw new ShadowEdgeError(
        'E_LANKUN_AGENT_API_REJECTED',
        '服务端确认的生成视频 SHA256 与本地文件不一致',
        { retryable: false },
      );
    }
    const responseFileName = typeof source.file_name === 'string' ? source.file_name : '';
    return {
      storageKey,
      fileName: responseFileName || fileName,
      size: bytes.length,
      sha256: localSha256,
    };
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    allowEmpty = false,
  ): Promise<unknown | undefined> {
    const response = await this.fetchImpl(`${this.apiBase}${DEVICE_PREFIX}${path}`, {
      method,
      headers: this.headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    if (allowEmpty && response.status === 204) return undefined;
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      let serverCode = '';
      try {
        const value = await response.json() as unknown;
        const record = asRecord(value);
        serverCode = textServerCode(record.code ?? record.error_code);
        if (typeof record.detail === 'string') {
          const serverDetail = record.detail;
          if (typeof serverDetail === 'string') detail = serverDetail.slice(0, 500);
        } else if (isRecordWithDetail(record.detail)) {
          detail = textServerCode(record.detail.message) || detail;
          serverCode ||= textServerCode(record.detail.code);
        }
      } catch {
        // 非 JSON 错误响应只保留状态码，避免把 HTML 或敏感正文写入日志。
      }
      throw apiError(response.status, detail, serverCode);
    }
    if (response.status === 204) return undefined;
    const textBody = await response.text();
    if (!textBody) return undefined;
    return JSON.parse(textBody) as unknown;
  }

  private headers(json: boolean): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.deviceToken) headers.Authorization = `Bearer ${this.deviceToken}`;
    if (json) headers['Content-Type'] = 'application/json';
    return headers;
  }
}

function normalizeApiBase(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ShadowEdgeError('E_INVALID_INPUT', 'Lankun 服务地址无效');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ShadowEdgeError('E_INVALID_INPUT', 'Lankun 服务地址只支持 HTTP(S)');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

function safeDevicePath(value: string): string {
  if (!value.startsWith(DEVICE_PREFIX) || value.includes('..')) {
    throw new ShadowEdgeError('E_PERMISSION_DENIED', '视频下载地址不属于设备执行接口');
  }
  return value;
}

function apiError(status: number, message: string, serverCode = ''): ShadowEdgeError {
  if (status === 401) {
    return new ShadowEdgeError('E_LANKUN_AGENT_UNAUTHORIZED', '设备配对已失效，请重新配对', {
      details: { status, server_code: serverCode },
    });
  }
  if (status >= 500 || status === 408 || status === 429) {
    return new ShadowEdgeError('E_LANKUN_AGENT_API_UNAVAILABLE', message, {
      retryable: true,
      details: { status, server_code: serverCode },
    });
  }
  return new ShadowEdgeError('E_LANKUN_AGENT_API_REJECTED', message, {
    retryable: status === 409,
    details: { status, server_code: serverCode },
  });
}

function textServerCode(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 120) : '';
}

function isRecordWithDetail(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertGenerationVideoSize(size: number): void {
  if (!Number.isInteger(size) || size <= 0) {
    throw new ShadowEdgeError(
      'E_LANKUN_AGENT_API_REJECTED',
      '生成视频为空或大小无效，已停止上传',
      { retryable: false },
    );
  }
  if (size > MAX_GENERATION_VIDEO_BYTES) {
    throw new ShadowEdgeError(
      'E_LANKUN_AGENT_API_REJECTED',
      `生成视频超过 500MB 上限（${size} 字节），已停止上传`,
      { retryable: false },
    );
  }
}

export function hasGenerationVideoMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const ascii = (start: number, length: number) => String.fromCharCode(
    ...bytes.subarray(start, start + length),
  );
  if (ascii(4, 4) === 'ftyp') return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return true;
  }
  return ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'AVI ';
}
