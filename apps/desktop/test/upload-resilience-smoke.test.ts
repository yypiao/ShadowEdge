import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import {
  connect as netConnect,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { CURRENT_CATALOG_VERSION, generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';
import type { Page } from 'patchright';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;
const FILE_SIZE = 16 * 1024 * 1024;
const HOST = 'upload.tiktok.com';
const sockets = new Set<Socket>();

interface ControlledProxy {
  server: NetServer;
  targets: string[];
}

interface UploadRecord {
  chunks: Buffer[];
  receivedBytes: number;
  completed: boolean;
  fileBytes?: number;
  fileSha256?: string;
}

function listen(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function portOf(server: HttpServer | NetServer): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务尚未监听');
  return address.port;
}

function trackSocket(socket: Socket): void {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
}

function uploadTargetCount(proxy: ControlledProxy): number {
  return proxy.targets.filter((target) => target.startsWith(`${HOST}:`)).length;
}

function controlledProxy(targetPort: () => number): ControlledProxy {
  const targets: string[] = [];
  const server = createNetServer((client) => {
    trackSocket(client);
    client.on('error', () => undefined);
    let input = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      client.pause();
      const header = input.subarray(0, end).toString('latin1');
      const target = header.split(' ')[1] ?? '';
      targets.push(target);
      const upstream = netConnect(targetPort(), '127.0.0.1');
      trackSocket(upstream);
      upstream.once('error', () => client.destroy());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        const remainder = input.subarray(end + 4);
        if (remainder.length) upstream.write(remainder);
        client.pipe(upstream).pipe(client);
        client.resume();
      });
    };
    client.on('data', onData);
  });
  server.on('connection', trackSocket);
  return { server, targets };
}

function makeProfile(dir: string, id: string): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id,
    orgId: 'local',
    name: id,
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({
      seed: id,
      platform: 'host',
      catalogVersion: CURRENT_CATALOG_VERSION,
    }),
    proxyId: 'upload-primary',
    backupProxyId: 'upload-backup',
    proxyFailover: { enabled: true },
    ownerId: 'local-user',
    sharedWith: [],
    storage: { userDataDir: join(dir, id), remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

async function upload(page: Page): Promise<{ fileBytes: number; fileSha256: string }> {
  return page.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>('#video');
    const file = input?.files?.[0];
    if (!file) throw new Error('测试文件未设置');
    const body = new FormData();
    body.append('video', file);
    const response = await fetch('/upload', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`上传 HTTP ${response.status}`);
    return (await response.json()) as { fileBytes: number; fileSha256: string };
  });
}

describe.skipIf(!SMOKE)('真实 Chromium 大文件上传韧性', () => {
  let dir: string;
  let kernel: BrowserKernel;
  let web: HttpServer;
  let primary: ControlledProxy;
  let backup: ControlledProxy;
  let behavior: 'slow' | 'drop-first' | 'allow';
  let dropRemaining: number;
  let uploads: UploadRecord[];
  const file = Buffer.alloc(FILE_SIZE);
  for (let index = 0; index < file.length; index += 1) file[index] = index % 251;
  const expectedSha256 = createHash('sha256').update(file).digest('hex');

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-upload-resilience-'));
    behavior = 'allow';
    dropRemaining = 0;
    uploads = [];
    web = createHttpServer((request, response) => {
      response.setHeader('Connection', 'close');
      if (request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'text/html' });
        response.end(
          '<!doctype html><title>upload</title><input id="video" type="file" accept="video/mp4">',
        );
        return;
      }
      if (request.method !== 'POST' || request.url !== '/upload') {
        response.writeHead(404).end();
        return;
      }
      const record: UploadRecord = { chunks: [], receivedBytes: 0, completed: false };
      uploads.push(record);
      request.on('data', (chunk: Buffer) => {
        record.chunks.push(chunk);
        record.receivedBytes += chunk.length;
        if (behavior === 'drop-first' && dropRemaining > 0 && record.receivedBytes >= 256 * 1024) {
          dropRemaining = 0;
          request.socket.destroy();
          return;
        }
        if (behavior === 'slow' && record.chunks.length % 16 === 0) {
          request.pause();
          setTimeout(() => request.resume(), 1);
        }
      });
      request.on('error', () => undefined);
      request.on('end', () => {
        record.completed = true;
        const body = Buffer.concat(record.chunks);
        const boundary = request.headers['content-type']?.match(/boundary=(.+)$/)?.[1];
        const headerEnd = body.indexOf('\r\n\r\n');
        const fileStart = headerEnd + 4;
        const fileEnd = boundary ? body.indexOf(Buffer.from(`\r\n--${boundary}--`), fileStart) : -1;
        if (headerEnd >= 0 && fileEnd >= fileStart) {
          const uploadedFile = body.subarray(fileStart, fileEnd);
          record.fileBytes = uploadedFile.length;
          record.fileSha256 = createHash('sha256').update(uploadedFile).digest('hex');
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({ fileBytes: record.fileBytes, fileSha256: record.fileSha256 }),
        );
      });
    });
    web.on('connection', trackSocket);
    primary = controlledProxy(() => portOf(web));
    backup = controlledProxy(() => portOf(web));
    await Promise.all([web, primary.server, backup.server].map(listen));
    kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
      resolveProxy: async (_profileId, proxyId) => {
        const server = proxyId === 'upload-primary' ? primary.server : backup.server;
        return { protocol: 'http', host: '127.0.0.1', port: portOf(server) };
      },
    });
  });

  afterEach(async () => {
    if (process.env.SHADOWEDGE_UPLOAD_DIAG === '1') {
      console.log(
        'UPLOAD_DIAG',
        JSON.stringify({
          behavior,
          uploads: uploads.map((item) => ({
            receivedBytes: item.receivedBytes,
            completed: item.completed,
            fileBytes: item.fileBytes,
          })),
          primaryTargets: primary.targets,
          backupTargets: backup.targets,
        }),
      );
    }
    await kernel.closeAll();
  });

  afterAll(async () => {
    await kernel?.closeAll().catch(() => undefined);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(
      [web, primary?.server, backup?.server]
        .filter((server) => server !== undefined)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function launch(id: string): Promise<Page> {
    const profile = makeProfile(dir, id);
    await kernel.launch(profile, {
      profileId: id,
      extraArgs: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`, '--proxy-bypass-list=<-loopback>'],
    });
    const context = kernel.getAutomationContext(id);
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`http://${HOST}:${portOf(web)}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    await page
      .locator('#video')
      .setInputFiles({ name: 'sample.mp4', mimeType: 'video/mp4', buffer: file });
    return page;
  }

  it('16MiB multipart 在慢速背压下经主代理完整上传且只接收一次', async () => {
    behavior = 'slow';
    uploads = [];
    const page = await launch('large-upload');
    const primaryBefore = uploadTargetCount(primary);
    const backupBefore = uploadTargetCount(backup);
    await expect(upload(page)).resolves.toEqual({
      fileBytes: FILE_SIZE,
      fileSha256: expectedSha256,
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      completed: true,
      fileBytes: FILE_SIZE,
      fileSha256: expectedSha256,
    });
    expect(uploadTargetCount(primary)).toBe(primaryBefore + 1);
    expect(uploadTargetCount(backup)).toBe(backupBefore);
    expect(kernel.getProxyStatus('large-upload')?.active).toBe('primary');
  }, 60000);

  it('正文传流中断不自动重放，只有显式重试才经备用上传一次', async () => {
    behavior = 'drop-first';
    dropRemaining = 1;
    uploads = [];
    const page = await launch('interrupted-upload');
    const primaryBefore = uploadTargetCount(primary);
    const backupBefore = uploadTargetCount(backup);

    await expect(upload(page)).rejects.toThrow();
    await expect
      .poll(() => kernel.getProxyStatus('interrupted-upload')?.active, { timeout: 10000 })
      .toBe('partial-backup');
    await page.waitForTimeout(500);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ completed: false });
    expect(uploadTargetCount(primary)).toBe(primaryBefore + 1);
    expect(uploadTargetCount(backup)).toBe(backupBefore);

    behavior = 'allow';
    await expect(upload(page)).resolves.toEqual({
      fileBytes: FILE_SIZE,
      fileSha256: expectedSha256,
    });
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toMatchObject({
      completed: true,
      fileBytes: FILE_SIZE,
      fileSha256: expectedSha256,
    });
    expect(uploadTargetCount(primary)).toBe(primaryBefore + 1);
    expect(uploadTargetCount(backup)).toBe(backupBefore + 1);
  }, 60000);
});
