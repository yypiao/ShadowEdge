import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JUEJIE_NATIVE_HOST_NAME,
  JUEJIE_OFFICIAL_EXTENSION_ID,
  LOCAL_BRIDGE_CHANNELS,
  NativeMessageDecoder,
  encodeNativeMessage,
  type DaemonWireMessage,
  type LocalBridgeCapabilities,
  type LocalBridgeChannel,
  type LocalBridgeEventName,
  type LocalBridgeEvents,
} from '@shadowedge/core';
import {
  LocalDaemonServer,
  probeDaemonSocket,
  type DaemonBridgeHandlers,
} from '../src/daemon-server.js';
import { installNativeMessagingHost } from '../src/native-manifest.js';
import { resolveDaemonPaths } from '../src/paths.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const daemonDistDir = resolve(testDir, '../dist');

function createStubHandlers(): DaemonBridgeHandlers {
  const stubs: Partial<Record<LocalBridgeChannel, (payload: unknown) => unknown>> = {};
  for (const ch of LOCAL_BRIDGE_CHANNELS) {
    stubs[ch] = () => {
      throw new Error(`stub unimplemented: ${ch}`);
    };
  }
  stubs['runtime:getCapabilities'] = (): LocalBridgeCapabilities => ({
    bridgeVersion: '1.0.0',
    shellKind: 'chromium-daemon',
    appVersion: '0.1.0',
    platform: 'macos',
    arch: 'arm64',
    deviceId: '00000000-0000-4000-8000-000000000001',
    kernelReady: true,
    kernelVersion: '156.0.8078.91',
    features: ['profile.launch.v1', 'proxy.chain.v1'],
  });
  stubs['runtime:listActive'] = () => [];
  // SAFETY: 所有 LOCAL_BRIDGE_CHANNELS 已在循环中初始化，满足完整契约映射。
  return stubs as unknown as DaemonBridgeHandlers;
}

describe('LocalDaemonServer & Native Messaging Host', () => {
  const tempDirs: string[] = [];
  const servers: LocalDaemonServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => undefined);
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('enforces token auth, origin allowlist, invokes bridge handlers, and broadcasts events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'juejie-daemon-test-'));
    tempDirs.push(dir);
    const listeners = new Set<
      <E extends LocalBridgeEventName>(event: E, payload: LocalBridgeEvents[E]) => void
    >();

    const server = new LocalDaemonServer({
      dataDir: dir,
      bridgeHandlers: createStubHandlers(),
      subscribeBridgeEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    servers.push(server);
    const started = await server.start();

    const probeOk = await probeDaemonSocket(started.socketPath, server.token);
    expect(probeOk.alive).toBe(true);
    expect(probeOk.daemonPid).toBe(process.pid);

    const probeBad = await probeDaemonSocket(started.socketPath, '0'.repeat(64));
    expect(probeBad.alive).toBe(false);

    // Connect and test allowed vs denied origin + broadcast event
    const messages: DaemonWireMessage[] = [];
    const socket = createConnection(started.socketPath);
    let buf = '';
    await new Promise<void>((resolveReady, rejectReady) => {
      socket.once('error', rejectReady);
      socket.once('connect', () => {
        socket.write(`${JSON.stringify({ kind: 'hello', token: server.token, clientId: 'test' })}\n`);
      });
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as DaemonWireMessage;
          messages.push(msg);
          if (msg.kind === 'hello_ack' && msg.ok) {
            socket.write(
              `${JSON.stringify({
                kind: 'invoke',
                id: 'req-bad-origin',
                channel: 'runtime:getCapabilities',
                origin: 'https://evil.example',
              })}\n`,
            );
            socket.write(
              `${JSON.stringify({
                kind: 'invoke',
                id: 'req-good-origin',
                channel: 'runtime:getCapabilities',
                origin: 'http://127.0.0.1:5178',
              })}\n`,
            );
          }
          if (messages.filter((m) => m.kind === 'response').length === 2) {
            for (const fn of listeners) {
              fn('runtime:profileStatus', {
                profileId: '11111111-1111-4111-8111-111111111111',
                status: 'running',
                exitIp: '203.0.113.10',
              });
            }
          }
          if (messages.some((m) => m.kind === 'event')) {
            resolveReady();
          }
        }
      });
    });
    socket.destroy();

    const denied = messages.find((m) => m.kind === 'response' && m.id === 'req-bad-origin');
    expect(denied).toMatchObject({
      kind: 'response',
      ok: false,
      error: { code: 'E_BRIDGE_ORIGIN_DENIED' },
    });

    const allowed = messages.find((m) => m.kind === 'response' && m.id === 'req-good-origin');
    expect(allowed).toMatchObject({
      kind: 'response',
      ok: true,
      result: { shellKind: 'chromium-daemon', kernelReady: true },
    });

    const evt = messages.find((m) => m.kind === 'event');
    expect(evt).toMatchObject({
      kind: 'event',
      event: 'runtime:profileStatus',
      payload: { status: 'running', exitIp: '203.0.113.10' },
    });
  });

  it('bridges real Chrome Native Messaging stdio frames through native-host.js to LocalDaemonServer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'juejie-native-host-test-'));
    tempDirs.push(dir);
    const listeners = new Set<
      <E extends LocalBridgeEventName>(event: E, payload: LocalBridgeEvents[E]) => void
    >();

    const server = new LocalDaemonServer({
      dataDir: dir,
      bridgeHandlers: createStubHandlers(),
      subscribeBridgeEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    servers.push(server);
    await server.start();

    const nativeHostScript = join(daemonDistDir, 'native-host.js');
    expect(existsSync(nativeHostScript)).toBe(true);

    const child = spawn(process.execPath, [nativeHostScript], {
      env: {
        ...process.env,
        SHADOWEDGE_DATA_DIR: dir,
        JUEJIE_DAEMON_AUTOSTART: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new NativeMessageDecoder();
    const received: DaemonWireMessage[] = [];

    await new Promise<void>((resolveDone, rejectDone) => {
      const timer = setTimeout(() => rejectDone(new Error('native host response timed out')), 5000);
      child.once('error', (err) => {
        clearTimeout(timer);
        rejectDone(err);
      });
      child.stdout.on('data', (chunk: Buffer) => {
        const frames = decoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        for (const frame of frames) {
          const msg = frame as DaemonWireMessage;
          received.push(msg);
          if (msg.kind === 'response' && msg.id === 'native-1') {
            for (const fn of listeners) {
              fn('runtime:stateSyncChanged', {
                profileId: '22222222-2222-4222-8222-222222222222',
                status: 'synced',
                generation: 3,
              });
            }
          }
          if (msg.kind === 'event' && msg.event === 'runtime:stateSyncChanged') {
            clearTimeout(timer);
            resolveDone();
          }
        }
      });

      child.stdin.write(
        encodeNativeMessage({
          kind: 'invoke',
          id: 'native-1',
          channel: 'runtime:getCapabilities',
          origin: 'http://127.0.0.1:5178',
        }),
      );
    });

    child.stdin.end();
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));

    expect(received[0]).toMatchObject({
      kind: 'response',
      id: 'native-1',
      ok: true,
      result: { shellKind: 'chromium-daemon', bridgeVersion: '1.0.0' },
    });
    expect(received[1]).toMatchObject({
      kind: 'event',
      event: 'runtime:stateSyncChanged',
      payload: { status: 'synced', generation: 3 },
    });
  });

  it('installs executable wrapper and NativeMessagingHosts manifest bound to official extension ID', () => {
    const dir = mkdtempSync(join(tmpdir(), 'juejie-manifest-test-'));
    tempDirs.push(dir);
    const customManifestDir = join(dir, 'custom-manifests');
    const paths = resolveDaemonPaths(dir);

    const installed = installNativeMessagingHost({
      paths,
      nativeHostScriptPath: join(daemonDistDir, 'native-host.js'),
      daemonEntryScriptPath: join(daemonDistDir, 'index.js'),
      includeSystemDirs: false,
      extraManifestDirs: [customManifestDir],
    });

    expect(installed.extensionId).toBe(JUEJIE_OFFICIAL_EXTENSION_ID);
    expect(existsSync(installed.wrapperPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(installed.wrapperPath).mode & 0o100).toBe(0o100);
    }

    const customManifestPath = join(customManifestDir, `${JUEJIE_NATIVE_HOST_NAME}.json`);
    const manifest = JSON.parse(readFileSync(customManifestPath, 'utf8')) as {
      name: string;
      path: string;
      type: string;
      allowed_origins: string[];
    };
    expect(manifest.name).toBe(JUEJIE_NATIVE_HOST_NAME);
    expect(manifest.path).toBe(installed.wrapperPath);
    expect(manifest.type).toBe('stdio');
    expect(manifest.allowed_origins).toEqual([`chrome-extension://${JUEJIE_OFFICIAL_EXTENSION_ID}/`]);
  });
});
