import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { DeviceApiClient } from './api-client.js';
import type { ExecutionWal } from './wal.js';

export class FinalClickGuard {
  private server?: Server;
  private port = 0;

  constructor(
    private readonly client: DeviceApiClient,
    private readonly wal: ExecutionWal,
    private readonly executionId: string,
  ) {}

  async start(): Promise<{ url: string; token: string }> {
    const existingToken = this.wal.value.guardToken;
    const token = existingToken || crypto.randomUUID().replace(/-/g, '');
    const server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        this.respond(response, 503, { granted: false, detail: 'permit_unavailable' });
      });
    });
    const preferredPort = this.wal.value.guardPort || 0;
    try {
      await listenOnLoopback(server, preferredPort);
    } catch (error) {
      if (!preferredPort || !isAddressInUse(error)) throw error;
      // 重启后旧端口可能已被其它进程占用；随机端口只影响尚未启动的新 run。
      await listenOnLoopback(server, 0);
    }
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('最终发布许可端口无效');
    }
    this.server = server;
    this.port = address.port;
    this.wal.update({ guardPort: this.port, guardToken: token });
    return { url: `http://127.0.0.1:${this.port}/final-click`, token };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    if (request.method !== 'POST' || request.url !== '/final-click') {
      this.respond(response, 404, { granted: false, detail: 'not_found' });
      return;
    }
    const authorization = request.headers.authorization ?? '';
    const expected = `Bearer ${this.wal.value.guardToken}`;
    if (!safeEqual(authorization, expected)) {
      this.respond(response, 401, { granted: false, detail: 'invalid_guard_token' });
      return;
    }
    const length = Number(request.headers['content-length'] ?? 0);
    if (!Number.isFinite(length) || length < 0 || length > 64 * 1024) {
      this.respond(response, 400, { granted: false, detail: 'invalid_body' });
      return;
    }
    request.resume();
    try {
      const result = await this.client.finalClickIntent(this.executionId);
      this.wal.update({
        phase: 'final_click_permitted',
        finalClickPermitGranted: true,
        finalClickPermit: result,
      });
      this.respond(response, 200, { granted: true, ...asRecord(result) });
    } catch (error) {
      const status = isConflict(error) ? 403 : 503;
      const message = error instanceof Error ? error.message.slice(0, 300) : 'permit_unavailable';
      this.respond(response, status, { granted: false, detail: message });
    }
  }

  private respond(
    response: import('node:http').ServerResponse,
    status: number,
    body: Record<string, unknown>,
  ): void {
    if (response.headersSent) return;
    const encoded = JSON.stringify(body);
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(encoded),
    });
    response.end(encoded);
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'details' in error && typeof error.details === 'object' && error.details !== null &&
    'status' in error.details && error.details.status === 409;
}

function isAddressInUse(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'code' in error && error.code === 'EADDRINUSE';
}

function listenOnLoopback(
  server: Server,
  port: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
