import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ShadowEdgeError,
  type KernelDistributionStatus,
  type KernelReleaseInfo,
  type KernelUpdateCheckResult,
  type KernelUpdateState,
} from '@shadowedge/core';
import {
  KernelUpdateService,
  type KernelReleaseDirectory,
} from '../src/main/services/kernel-update-service.js';

const VERSION = '156.0.8078.91-proxy-lock-r2';
const INSTALLED: KernelDistributionStatus = {
  available: true,
  trustedKeyConfigured: true,
  activeVersion: VERSION,
  installations: [],
};

describe('内核在线更新服务', () => {
  let dataDir: string;
  let servers: Server[];

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'shadowedge-kernel-update-'));
    servers = [];
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })));
    await rm(dataDir, { recursive: true, force: true });
  });

  it('检查更新、下载校验、手动安装和清理安装包形成闭环', async () => {
    const payload = Buffer.from('signed-kernel-zip');
    const http = await downloadServer(payload);
    const release = makeRelease(http.url, payload);
    const releases = fakeDirectory(release);
    const install = vi.fn(async () => INSTALLED);
    const states: KernelUpdateState[] = [];
    const service = new KernelUpdateService({
      dataDir, releases, install, onStateChange: (state) => states.push(state),
    });

    await expect(service.check()).resolves.toMatchObject({ phase: 'available' });
    await expect(service.download(VERSION)).resolves.toMatchObject({
      phase: 'ready', downloadedBytes: payload.length,
    });
    expect(existsSync(join(dataDir, 'kernel-updates', `${VERSION}.zip`))).toBe(true);
    expect(install).not.toHaveBeenCalled();

    await expect(service.installPending()).resolves.toMatchObject({
      phase: 'installed', installedVersion: VERSION,
    });
    expect(install).toHaveBeenCalledOnce();
    expect(existsSync(join(dataDir, 'kernel-updates', `${VERSION}.zip`))).toBe(false);
    expect(states.some((state) => state.phase === 'downloading')).toBe(true);
    expect(states.at(-1)?.phase).toBe('installed');
  });

  it('无更新时进入已是最新，不触发下载', async () => {
    const release = makeRelease('https://cdn.example.com/kernel.zip', Buffer.from('x'));
    const result: KernelUpdateCheckResult = {
      release, updateAvailable: false, checkedAt: '2026-12-04T00:00:00.000Z',
    };
    const releases: KernelReleaseDirectory = {
      latest: async () => result,
      exact: async () => { throw new Error('不应查询精确版本'); },
    };
    const service = new KernelUpdateService({ dataDir, releases, install: async () => INSTALLED });
    await expect(service.check()).resolves.toMatchObject({ phase: 'up-to-date' });
  });

  it('SHA-256 不符时删除残包并要求重新下载', async () => {
    const payload = Buffer.from('actual-package');
    const http = await downloadServer(payload);
    const release = {
      ...makeRelease(http.url, payload),
      artifact: {
        ...makeRelease(http.url, payload).artifact,
        sha256: createHash('sha256').update('different').digest('hex'),
      },
    };
    const install = vi.fn(async () => INSTALLED);
    const service = new KernelUpdateService({ dataDir, releases: fakeDirectory(release), install });

    await service.check();
    const state = await service.download(VERSION);
    expect(state).toMatchObject({
      phase: 'error', retryAction: 'download', canRetry: true,
      error: { code: 'E_KERNEL_UPDATE_HASH_MISMATCH' },
    });
    expect(existsSync(join(dataDir, 'kernel-updates', `${VERSION}.zip.part`))).toBe(false);
    expect(install).not.toHaveBeenCalled();
  });

  it('取消后保留部分文件，新服务可通过 Range 断点续传', async () => {
    const payload = Buffer.alloc(4 * 1024 * 1024, 7);
    const http = await downloadServer(payload, { slow: true });
    const states: KernelUpdateState[] = [];
    const first = new KernelUpdateService({
      dataDir, releases: fakeDirectory(makeRelease(http.url, payload)), install: async () => INSTALLED,
      onStateChange: (state) => states.push(state),
    });
    const downloading = first.download(VERSION);
    await waitFor(async () => states.some((state) => state.phase === 'downloading' && state.downloadedBytes > 0));
    const duplicate = await first.download(VERSION);
    expect(duplicate.phase).toBe('downloading');
    expect(http.requests.filter((request) => request.range === undefined)).toHaveLength(1);

    first.cancel();
    const cancelled = await downloading;
    expect(cancelled.phase).toBe('cancelled');
    const partialSize = await partSize(dataDir, VERSION);
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(payload.length);

    const resumedHttp = await downloadServer(payload);
    const second = new KernelUpdateService({
      dataDir,
      releases: fakeDirectory(makeRelease(resumedHttp.url, payload)),
      install: async () => INSTALLED,
    });
    const ready = await second.download(VERSION);
    expect(ready.phase).toBe('ready');
    expect(resumedHttp.requests).toHaveLength(1);
    expect(resumedHttp.requests[0].range).toBe(`bytes=${partialSize}-`);
    expect(await readFile(join(dataDir, 'kernel-updates', `${VERSION}.zip`))).toEqual(payload);
  }, 20000);

  it('下载服务错误返回可重试的网络错误', async () => {
    const payload = Buffer.from('unused');
    const http = await downloadServer(payload, { status: 503 });
    const release = makeRelease(http.url, payload);
    const service = new KernelUpdateService({
      dataDir, releases: fakeDirectory(release), install: async () => INSTALLED,
    });
    await service.check();
    await expect(service.download(VERSION)).resolves.toMatchObject({
      phase: 'error', retryAction: 'download', canRetry: true,
      error: { code: 'E_KERNEL_UPDATE_DOWNLOAD_FAILED' },
    });
  });

  it('环境忙碌时保留已验签包，停止环境后可直接重新安装', async () => {
    const payload = Buffer.from('signed-kernel-zip');
    const http = await downloadServer(payload);
    const release = makeRelease(http.url, payload);
    const install = vi.fn()
      .mockImplementationOnce(() => {
        throw new ShadowEdgeError('E_PROFILE_BUSY', '请先停止全部环境');
      })
      .mockResolvedValueOnce(INSTALLED);
    const service = new KernelUpdateService({
      dataDir, releases: fakeDirectory(release), install,
    });
    await service.check();
    expect((await service.download(VERSION)).phase).toBe('ready');

    const busy = await service.installPending();
    expect(busy).toMatchObject({
      phase: 'error', retryAction: 'install', canRetry: true,
      error: { code: 'E_PROFILE_BUSY' },
    });
    expect(existsSync(join(dataDir, 'kernel-updates', `${VERSION}.zip`))).toBe(true);

    await expect(service.installPending()).resolves.toMatchObject({ phase: 'installed' });
    expect(install).toHaveBeenCalledTimes(2);
  });

  function fakeDirectory(release: KernelReleaseInfo): KernelReleaseDirectory {
    return {
      latest: async () => ({ release, updateAvailable: true, checkedAt: '2026-12-04T00:00:00.000Z' }),
      exact: async () => release,
    };
  }

  async function downloadServer(
    payload: Buffer,
    options: { status?: number; slow?: boolean } = {},
  ): Promise<{ url: string; requests: Array<{ range?: string }> }> {
    const requests: Array<{ range?: string }> = [];
    const server = createServer((request, response) => {
      const range = request.headers.range;
      requests.push({ range });
      if (options.status && options.status >= 400) {
        response.writeHead(options.status);
        response.end();
        return;
      }

      if (options.slow) {
        response.writeHead(200, {
          'Content-Length': String(payload.length),
          'Content-Type': 'application/zip',
        });
        const chunkSize = 16 * 1024;
        let offset = 0;
        const timer = setInterval(() => {
          if (response.destroyed) {
            clearInterval(timer);
            return;
          }
          if (offset >= payload.length) {
            clearInterval(timer);
            response.end();
            return;
          }
          const end = Math.min(offset + chunkSize, payload.length);
          response.write(payload.subarray(offset, end));
          offset = end;
        }, 5);
        request.on('close', () => clearInterval(timer));
        return;
      }

      if (range) {
        const match = range.match(/^bytes=(\d+)-$/);
        const start = match ? Number(match[1]) : 0;
        if (!match || start >= payload.length) {
          response.writeHead(416);
          response.end();
          return;
        }
        response.writeHead(206, {
          'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
          'Content-Length': String(payload.length - start),
          'Content-Type': 'application/zip',
        });
        response.end(payload.subarray(start));
        return;
      }
      response.writeHead(200, {
        'Content-Length': String(payload.length),
        'Content-Type': 'application/zip',
      });
      response.end(payload);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('测试下载服务端口无效');
    return { url: `http://127.0.0.1:${address.port}/kernel.zip`, requests };
  }
});

function makeRelease(url: string, payload: Buffer): KernelReleaseInfo {
  return {
    releaseVersion: VERSION,
    releaseCode: 2,
    chromiumVersion: '156.0.8078.91',
    patchRevision: 2,
    severity: 'recommended',
    releaseNotes: '测试更新说明',
    artifact: {
      platform: 'macos',
      arch: process.arch,
      fileName: 'kernel.zip',
      sizeBytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      downloadUrl: url,
    },
  };
}

async function partSize(dataDir: string, version: string): Promise<number> {
  try {
    return (await readFile(join(dataDir, 'kernel-updates', `${version}.zip.part`))).length;
  } catch {
    return 0;
  }
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等待内核下载状态超时');
}
