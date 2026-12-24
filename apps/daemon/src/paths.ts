import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface DaemonPaths {
  dataDir: string;
  socketPath: string;
  tokenPath: string;
  pidPath: string;
  logPath: string;
  consoleUserDataDir: string;
  nativeHostBinPath: string;
}

export function resolveDaemonDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.SHADOWEDGE_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);
  const home = homedir();
  if (process.platform === 'darwin') {
    const devDir = join(home, 'Library', 'Application Support', '@shadowedge', 'desktop');
    const prodDir = join(home, 'Library', 'Application Support', 'ShadowEdge');
    return existsSync(prodDir) && !existsSync(devDir) ? prodDir : devDir;
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const devDir = join(appData, '@shadowedge', 'desktop');
    const prodDir = join(appData, 'ShadowEdge');
    return existsSync(prodDir) && !existsSync(devDir) ? prodDir : devDir;
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(configHome, '@shadowedge', 'desktop');
}

export function resolveDaemonPaths(dataDir = resolveDaemonDataDir()): DaemonPaths {
  const normalized = resolve(dataDir);
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  // macOS Unix socket 路径上限约 104 字节，长 dataDir（如临时测试目录）自动回落短路径。
  const candidateSock = join(normalized, 'daemon.sock');
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\juejie-daemon-${hash}`
      : candidateSock.length > 95
        ? `/tmp/juejie-daemon-${hash}.sock`
        : candidateSock;

  return {
    dataDir: normalized,
    socketPath,
    tokenPath: join(normalized, 'daemon.token'),
    pidPath: join(normalized, 'daemon.pid'),
    logPath: join(normalized, 'daemon.log'),
    consoleUserDataDir: join(normalized, 'console-browser'),
    nativeHostBinPath: join(
      normalized,
      'bin',
      process.platform === 'win32' ? 'juejie-native-host.cmd' : 'juejie-native-host',
    ),
  };
}
