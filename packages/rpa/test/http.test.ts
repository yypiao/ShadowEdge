import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { RpaNodeExecution } from '../src/session.js';
import { nodeExecutors } from '../src/executors.js';

const httpExecutor = nodeExecutors.get('http')!;
const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

function execution(params: Record<string, unknown>, inputs: Record<string, unknown> = {}) {
  const controller = new AbortController();
  return {
    node: { id: 'guard', kind: 'http' as const, params },
    inputs,
    outputs: {},
    loopIndices: {},
    signal: controller.signal,
    deadlineAt: Date.now() + 30_000,
  } as unknown as RpaNodeExecution;
}

async function listen(handler: Parameters<ReturnType<typeof createServer>>[0]) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/final-click` };
}

describe('loopback http node', () => {
  it('posts interpolated guard credentials and accepts 2xx', async () => {
    let authorization = '';
    const { url } = await listen((req, res) => {
      authorization = String(req.headers.authorization || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"granted":true}');
    });
    const exec = execution({
      url: '{{inputs.guard_url}}',
      method: 'POST',
      headers: { Authorization: 'Bearer {{inputs.guard_token}}' },
      body: '{}',
      outputKey: 'guard_response',
    }, { guard_url: url, guard_token: 'secret' });

    await httpExecutor(exec);
    expect(authorization).toBe('Bearer secret');
    expect(exec.outputs.guard_response).toContain('granted');
  });

  it('fails closed on non-2xx', async () => {
    const { url } = await listen((_req, res) => {
      res.writeHead(409);
      res.end('denied');
    });
    const exec = execution({ url, method: 'POST' });
    await expect(httpExecutor(exec)).rejects.toThrow(/409/);
  });

  it('rejects non-loopback URLs before making a request', async () => {
    const exec = execution({ url: 'https://example.com/guard' });
    await expect(httpExecutor(exec)).rejects.toThrow(/回环地址/);
  });
});
