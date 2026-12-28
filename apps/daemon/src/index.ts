import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createConsoleLogger,
  parseAllowedConsoleOrigins,
  ShadowEdgeError,
  type LocalBridgeEventName,
  type LocalBridgeEvents,
  type LocalBridgeShellKind,
  type Logger,
} from '@shadowedge/core';
import { resolveFallbackWorkspaceKernelExecutable } from './chromium-launcher.js';
import { LocalDaemonServer, type DaemonBridgeHandlers } from './daemon-server.js';
import { IdleExitGuard, resolveDaemonIdleExitMs } from './idle-exit-guard.js';
import { resolveDaemonDataDir, resolveDaemonPaths } from './paths.js';

interface LoadedHeadlessEngine {
  readonly dataDir: string;
  readonly deviceId: string;
  readonly bridgeHandlers: DaemonBridgeHandlers;
  subscribeBridgeEvent(
    listener: <E extends LocalBridgeEventName>(event: E, payload: LocalBridgeEvents[E]) => void,
  ): () => void;
  getActiveCount(): number;
  shutdown(): Promise<void>;
}

interface HeadlessEngineModule {
  createHeadlessEngine(options?: {
    dataDir?: string;
    appVersion?: string;
    shellKind?: LocalBridgeShellKind;
    logger?: Logger;
    env?: NodeJS.ProcessEnv;
  }): Promise<LoadedHeadlessEngine>;
}

function resolveHeadlessEngineEntry(): string {
  const explicit = process.env.SHADOWEDGE_HEADLESS_ENGINE_PATH?.trim();
  if (explicit && existsSync(explicit)) return resolve(explicit);
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, '../../desktop/dist/headless/headless-engine.js'),
    resolve(currentDir, '../../../apps/desktop/dist/headless/headless-engine.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new ShadowEdgeError(
    'E_INTERNAL',
    '未找到编译后的无头本地引擎（apps/desktop/dist/headless/headless-engine.js），请先执行 pnpm build:daemon',
  );
}

export async function startStandaloneDaemon(): Promise<{
  server: LocalDaemonServer;
  engine: LoadedHeadlessEngine;
}> {
  const logger = createConsoleLogger({ component: 'juejie-daemon' });
  const dataDir = resolveDaemonDataDir(process.env);
  const paths = resolveDaemonPaths(dataDir);
  const engineEntry = resolveHeadlessEngineEntry();
  const mod = (await import(pathToFileURL(engineEntry).href)) as HeadlessEngineModule;

  const daemonEnv: NodeJS.ProcessEnv = { ...process.env };
  const fallbackKernel = resolveFallbackWorkspaceKernelExecutable(dataDir, daemonEnv);
  if (fallbackKernel) {
    daemonEnv.SHADOWEDGE_KERNEL_EXECUTABLE = fallbackKernel;
    logger.info('未找到已安装受管内核，自动回退使用工作区本地内核', {
      executablePath: fallbackKernel,
    });
  }

  const engine = await mod.createHeadlessEngine({
    dataDir,
    shellKind: 'chromium-daemon',
    logger: logger.child({ component: 'engine' }),
    env: daemonEnv,
  });

  let idleGuard: IdleExitGuard | undefined;
  let unsubscribeGuard: (() => void) | undefined;
  let stopping = false;

  const server = new LocalDaemonServer({
    paths,
    bridgeHandlers: engine.bridgeHandlers,
    subscribeBridgeEvent: (listener) => engine.subscribeBridgeEvent(listener),
    allowedOrigins: parseAllowedConsoleOrigins(process.env.SHADOWEDGE_BRIDGE_ALLOWED_ORIGINS),
    logger,
    onClientsChange: (count) => idleGuard?.notifyClientCount(count),
  });

  await server.start();

  const gracefulStop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    idleGuard?.stop();
    unsubscribeGuard?.();
    unsubscribeGuard = undefined;
    logger.info('收到停止信号，正在安全回收隔离店铺并退出 Daemon', { signal });
    await server.stop().catch(() => undefined);
    await engine.shutdown().catch(() => undefined);
    process.exit(0);
  };

  const idleExitMs = resolveDaemonIdleExitMs(process.env);
  if (idleExitMs > 0) {
    idleGuard = new IdleExitGuard({
      idleExitMs,
      getClientCount: () => server.getClientCount(),
      getActiveProfileCount: () => engine.getActiveCount(),
      onIdleExit: () => void gracefulStop('IDLE_EXIT'),
      logger,
    });
    unsubscribeGuard = engine.subscribeBridgeEvent(() => {
      idleGuard?.notifyActivityChanged();
    });
  }

  process.once('SIGINT', () => void gracefulStop('SIGINT'));
  process.once('SIGTERM', () => void gracefulStop('SIGTERM'));

  return { server, engine };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void startStandaloneDaemon().catch((error) => {
    process.stderr.write(
      `[juejie-daemon] 启动失败: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
