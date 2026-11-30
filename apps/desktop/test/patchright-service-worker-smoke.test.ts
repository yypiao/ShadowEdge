import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateFingerprint, buildInjectionScript } from '@shadowedge/fingerprint';
import { chromium, type BrowserContext } from 'patchright';

const executablePath = process.env.SHADOWEDGE_CHROMIUM_EXECUTABLE
  ?? process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

describe.skipIf(!SMOKE)('Patchright ServiceWorker 能力屏蔽兼容性', () => {
  let dir: string;
  let context: BrowserContext | undefined;
  let server: Server | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-sw-shield-'));
  });

  afterEach(async () => {
    await context?.close();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('TikTok 风格 in 检测不会进入不存在的 ServiceWorker 方法', async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>sw-shield</title><script>
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.addEventListener('message', () => {});
        }
        document.documentElement.dataset.guardCompleted = 'true';
      </script>`);
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    context = await chromium.launchPersistentContext(join(dir, 'profile'), {
      executablePath,
      headless: true,
      args: ['--no-sandbox'],
    });
    const controlPage = context.pages()[0] ?? await context.newPage();
    await controlPage.goto(url);
    const control = await controlPage.evaluate(() => ({
      available: 'serviceWorker' in navigator,
      guardCompleted: document.documentElement.dataset.guardCompleted,
    }));
    expect(control).toEqual({ available: true, guardCompleted: 'true' });
    await context.close();

    context = await chromium.launchPersistentContext(join(dir, 'shielded-profile'), {
      executablePath,
      headless: true,
      args: ['--no-sandbox'],
    });
    const errors: string[] = [];
    await context.addInitScript({
      content: `${buildInjectionScript(generateFingerprint({ seed: 'sw-shield-smoke' }))}\n;globalThis.__fingerprintInjectionCompleted = true;`,
    });
    const shieldedPage = context.pages()[0] ?? await context.newPage();
    shieldedPage.on('pageerror', (error) => errors.push(error.message));
    await shieldedPage.goto(url);
    const cdp = await context.newCDPSession(shieldedPage);
    const evaluation = await cdp.send('Runtime.evaluate', {
      expression: `({
        injectionCompleted: globalThis.__fingerprintInjectionCompleted === true,
        available: 'serviceWorker' in navigator,
        value: typeof navigator.serviceWorker,
        guardCompleted: document.documentElement.dataset.guardCompleted,
      })`,
      returnByValue: true,
    });
    const shielded = evaluation.result.value;
    await cdp.detach();
    expect(errors).toEqual([]);
    expect(shielded).toEqual({
      injectionCompleted: true,
      available: false,
      value: 'undefined',
      guardCompleted: 'true',
    });
  });
});
