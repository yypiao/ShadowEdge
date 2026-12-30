import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  JUEJIE_OFFICIAL_EXTENSION_ID,
  LOCAL_BRIDGE_CHANNELS,
  type LocalBridgeCapabilities,
  type LocalBridgeChannel,
  type LocalBridgeEventName,
  type LocalBridgeEvents,
} from '@shadowedge/core';
import { LocalDaemonServer, type DaemonBridgeHandlers } from '../src/daemon-server.js';
import { installNativeMessagingHost } from '../src/native-manifest.js';
import { launchConsoleChromium } from '../src/chromium-launcher.js';
import { resolveDaemonPaths } from '../src/paths.js';

const ENABLED = process.env.SHADOWEDGE_CHROMIUM_DAEMON_E2E === '1';
const testDir = dirname(fileURLToPath(import.meta.url));
const daemonRoot = resolve(testDir, '..');
const daemonDistDir = join(daemonRoot, 'dist');
const extensionDir = join(daemonRoot, 'extension');

async function findFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => res());
  });
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((res) => srv.close(() => res()));
  return port;
}

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

async function waitForPageTarget(port: number, urlPrefix: string): Promise<CdpTarget> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as CdpTarget[];
        const found = list.find(
          (t) => t.type === 'page' && t.url.startsWith(urlPrefix) && t.webSocketDebuggerUrl,
        );
        if (found) return found;
      }
    } catch {
      // Chromium still starting
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for Chromium tab at ${urlPrefix}`);
}

class SimpleCdpClient {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const data = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof data.id !== 'number') return;
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error.message || 'CDP error'));
      else entry.resolve(data.result);
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket failed')), { once: true });
    });
    return new SimpleCdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`CDP timeout: ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveCall(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectCall(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

function createE2eHandlers(): DaemonBridgeHandlers {
  const stubs: Partial<Record<LocalBridgeChannel, (payload: unknown) => unknown>> = {};
  for (const ch of LOCAL_BRIDGE_CHANNELS) {
    stubs[ch] = () => ({ ok: true });
  }
  stubs['runtime:getCapabilities'] = (): LocalBridgeCapabilities => ({
    bridgeVersion: '1.0.0',
    shellKind: 'chromium-daemon',
    appVersion: '0.1.0',
    platform: 'macos',
    arch: process.arch,
    deviceId: '00000000-0000-4000-8000-000000000099',
    kernelReady: true,
    kernelVersion: '156.0.8078.91',
    features: [
      'profile.launch.v1',
      'proxy.chain.v1',
      'proxy.failover.v1',
      'account.autofill.v1',
      'kernel.update.v1',
    ],
  });
  stubs['runtime:listActive'] = () => [];
  stubs['kernel:getStatus'] = () => ({
    fallbackPolicy: 'require-chromium-cdp',
    available: true,
    source: 'environment',
    resolvedExecutablePath: process.env.SHADOWEDGE_KERNEL_EXECUTABLE,
  });
  stubs['kernelUpdate:getState'] = () => ({ phase: 'idle' });
  stubs['migration:inspectLocal'] = () => ({
    hasLegacyData: false,
    profileCount: 0,
    groupCount: 0,
    proxyCount: 0,
    accountCount: 0,
    storageStateCount: 0,
  });
  // SAFETY: 所有 LOCAL_BRIDGE_CHANNELS 已在循环中初始化。
  return stubs as unknown as DaemonBridgeHandlers;
}

describe.skipIf(!ENABLED)('Real Patched Chromium + MV3 Extension + Local Daemon E2E', () => {
  const dir = mkdtempSync(join(tmpdir(), 'juejie-chromium-e2e-'));
  let server: LocalDaemonServer | undefined;
  let browserPid: number | undefined;

  afterAll(async () => {
    if (browserPid) {
      try {
        process.kill(browserPid, 'SIGTERM');
      } catch {
        // already exited
      }
      await delay(500);
    }
    await server?.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    'injects window.juejieBridge in real Patched Chromium 156 and completes Native Messaging round-trip to Local Daemon',
    async () => {
      const listeners = new Set<
        <E extends LocalBridgeEventName>(event: E, payload: LocalBridgeEvents[E]) => void
      >();
      const paths = resolveDaemonPaths(dir);
      server = new LocalDaemonServer({
        paths,
        bridgeHandlers: createE2eHandlers(),
        subscribeBridgeEvent: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      });
      await server.start();

      const installed = installNativeMessagingHost({
        paths,
        nativeHostScriptPath: join(daemonDistDir, 'native-host.js'),
        daemonEntryScriptPath: join(daemonDistDir, 'index.js'),
        includeSystemDirs: true,
      });
      expect(installed.extensionId).toBe(JUEJIE_OFFICIAL_EXTENSION_ID);

      const debugPort = await findFreePort();
      const consoleUrl =
        process.env.SHADOWEDGE_CONSOLE_URL ||
        'http://127.0.0.1:5178/?apiBaseUrl=http%3A%2F%2F127.0.0.1%3A18787';

      const launched = launchConsoleChromium({
        consoleUrl,
        extensionDir,
        paths,
        remoteDebuggingPort: debugPort,
        detached: false,
      });
      browserPid = launched.pid;

      const target = await waitForPageTarget(debugPort, 'http://127.0.0.1:5178');
      const cdp = await SimpleCdpClient.connect(target.webSocketDebuggerUrl!);
      try {
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');
        // Wait for React Airlock + LocalBridge capability handshake to settle
        await delay(2500);

        const evalRes = await cdp.send<{
          result?: { value?: { hasBridge: boolean; cap?: LocalBridgeCapabilities; bodyText: string } };
          exceptionDetails?: { text?: string };
        }>('Runtime.evaluate', {
          expression: `(async () => {
            const hasBridge = typeof window.juejieBridge?.invoke === 'function';
            let cap = undefined;
            if (hasBridge) {
              cap = await window.juejieBridge.invoke('runtime:getCapabilities');
            }
            return {
              hasBridge,
              cap,
              bodyText: document.body.innerText.slice(0, 600),
            };
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });

        expect(evalRes.exceptionDetails).toBeUndefined();
        const val = evalRes.result?.value;
        expect(val?.hasBridge).toBe(true);
        expect(val?.cap?.shellKind).toBe('chromium-daemon');
        expect(val?.cap?.kernelReady).toBe(true);
        expect(val?.bodyText).toContain('铜葫芦本地引擎');
        expect(val?.bodyText).not.toMatch(/chromium/i);

        const screenshotDir = process.env.SHADOWEDGE_E2E_SCREENSHOT_DIR;
        if (screenshotDir) {
          mkdirSync(screenshotDir, { recursive: true });
          const shotDark = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
          writeFileSync(
            join(screenshotDir, '01-chromium-daemon-airlock-dark.png'),
            Buffer.from(shotDark.data, 'base64'),
          );

          // Toggle Daylight Precision light theme and capture second screenshot
          await cdp.send('Runtime.evaluate', {
            expression: `(() => {
              const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('浅色') || b.title?.includes('浅色') || b.getAttribute('aria-label')?.includes('主题'));
              if (btn) btn.click();
              return Boolean(btn);
            })()`,
            returnByValue: true,
          });
          await delay(400);
          const shotLight = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
          writeFileSync(
            join(screenshotDir, '02-chromium-daemon-airlock-light.png'),
            Buffer.from(shotLight.data, 'base64'),
          );
        }
      } finally {
        cdp.close();
      }
    },
    45_000,
  );
});
