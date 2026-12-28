import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { probeDaemonSocket, readDaemonToken } from './daemon-server.js';
import {
  launchConsoleChromium,
  resolveConsoleChromiumExecutable,
} from './chromium-launcher.js';
import { installNativeMessagingHost } from './native-manifest.js';
import { resolveDaemonDataDir, resolveDaemonPaths } from './paths.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const daemonRoot = resolve(currentDir, '..');
const daemonEntry = join(currentDir, 'index.js');
const nativeHostEntry = join(currentDir, 'native-host.js');
const extensionDir = join(daemonRoot, 'extension');

async function ensureDaemonRunning(dataDir: string): Promise<{ pid?: number; reused: boolean }> {
  const paths = resolveDaemonPaths(dataDir);
  const token = readDaemonToken(paths.tokenPath);
  if (token) {
    const probe = await probeDaemonSocket(paths.socketPath, token, 1000);
    if (probe.alive) {
      return { pid: probe.daemonPid, reused: true };
    }
  }

  mkdirSync(dirname(paths.logPath), { recursive: true });
  const logFd = openSync(paths.logPath, 'a');
  const child = spawn(process.execPath, [daemonEntry], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, SHADOWEDGE_DATA_DIR: dataDir },
  });
  closeSync(logFd);
  child.unref();

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const t = readDaemonToken(paths.tokenPath);
    if (t) {
      const probe = await probeDaemonSocket(paths.socketPath, t, 800);
      if (probe.alive) {
        return { pid: probe.daemonPid ?? child.pid, reused: false };
      }
    }
    await delay(150);
  }
  throw new Error(`等待 JueJie Local Daemon 启动超时，请查看日志: ${paths.logPath}`);
}

async function stopDaemon(dataDir: string): Promise<boolean> {
  const paths = resolveDaemonPaths(dataDir);
  if (!existsSync(paths.pidPath)) return false;
  const pid = Number(readFileSync(paths.pidPath, 'utf8').trim());
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || 'launch-console';
  const dataDir = resolveDaemonDataDir(process.env);
  const paths = resolveDaemonPaths(dataDir);

  if (cmd === 'install-host') {
    const installed = installNativeMessagingHost({
      paths,
      nativeHostScriptPath: nativeHostEntry,
      daemonEntryScriptPath: daemonEntry,
      allowedOriginsEnv: process.env.SHADOWEDGE_BRIDGE_ALLOWED_ORIGINS,
      kernelExecutableEnv: process.env.SHADOWEDGE_KERNEL_EXECUTABLE,
    });
    console.log(JSON.stringify(installed, null, 2));
    return;
  }

  if (cmd === 'start-daemon') {
    const res = await ensureDaemonRunning(dataDir);
    console.log(JSON.stringify({ ok: true, ...res, socketPath: paths.socketPath }));
    return;
  }

  if (cmd === 'status') {
    const token = readDaemonToken(paths.tokenPath);
    const probe = token
      ? await probeDaemonSocket(paths.socketPath, token, 1000)
      : { alive: false };
    console.log(JSON.stringify({ ...probe, socketPath: paths.socketPath, dataDir }));
    return;
  }

  if (cmd === 'stop-daemon') {
    const stopped = await stopDaemon(dataDir);
    console.log(JSON.stringify({ stopped }));
    return;
  }

  if (cmd === 'launch-console') {
    const executablePath = resolveConsoleChromiumExecutable(dataDir, undefined, process.env);
    const installed = installNativeMessagingHost({
      paths,
      nativeHostScriptPath: nativeHostEntry,
      daemonEntryScriptPath: daemonEntry,
      allowedOriginsEnv: process.env.SHADOWEDGE_BRIDGE_ALLOWED_ORIGINS,
      kernelExecutableEnv: process.env.SHADOWEDGE_KERNEL_EXECUTABLE,
    });
    const daemon = await ensureDaemonRunning(dataDir);
    const consoleUrl =
      process.env.SHADOWEDGE_CONSOLE_URL?.trim() ||
      'https://b.lankun.xyz/';
    const debugPort = Number(process.env.JUEJIE_CONSOLE_DEBUG_PORT || '0');
    const launched = launchConsoleChromium({
      consoleUrl,
      extensionDir,
      paths,
      executablePath,
      remoteDebuggingPort: Number.isFinite(debugPort) && debugPort > 0 ? debugPort : undefined,
      detached: true,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          daemonPid: daemon.pid,
          daemonReused: daemon.reused,
          browserPid: launched.pid,
          executablePath: launched.executablePath,
          consoleUrl: launched.consoleUrl,
          extensionId: installed.extensionId,
          manifests: installed.manifestPaths,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`未知命令: ${cmd}（支持 launch-console | start-daemon | install-host | status | stop-daemon）`);
}

void main().catch((error) => {
  console.error(`[juejie-cli] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
