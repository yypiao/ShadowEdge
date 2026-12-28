import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import type { SystemProxyStatus } from '@shadowedge/core/local-bridge';

const execFileAsync = promisify(execFile);

export interface DetectedSystemProxyEndpoint {
  protocol: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  source: 'macos-scutil' | 'windows-registry' | 'env';
}

/** 解析 macOS `scutil --proxy` 输出，优先返回已启用的 HTTP/HTTPS 代理，其次 SOCKS5。 */
export function parseMacOsScutilProxy(stdout: string): DetectedSystemProxyEndpoint | undefined {
  const fields = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const idx = rawLine.indexOf(':');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const value = rawLine.slice(idx + 1).trim();
    if (key && value) fields.set(key, value);
  }

  const pickEndpoint = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    protocol: 'http' | 'https' | 'socks5',
  ): DetectedSystemProxyEndpoint | undefined => {
    if (fields.get(enableKey) !== '1') return undefined;
    const host = fields.get(hostKey)?.trim();
    const port = Number(fields.get(portKey) ?? '');
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { protocol, host, port, source: 'macos-scutil' };
  };

  return (
    pickEndpoint('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http') ??
    pickEndpoint('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http') ??
    pickEndpoint('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5')
  );
}

/** 解析环境变量中的代理地址（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）。 */
export function parseEnvSystemProxy(env: NodeJS.ProcessEnv): DetectedSystemProxyEndpoint | undefined {
  const raw =
    env.HTTPS_PROXY?.trim() ||
    env.https_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.ALL_PROXY?.trim() ||
    env.all_proxy?.trim();
  if (!raw) return undefined;
  try {
    const normalized = raw.includes('://') ? raw : `http://${raw}`;
    const u = new URL(normalized);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    const protocol: 'http' | 'https' | 'socks5' = u.protocol.startsWith('socks')
      ? 'socks5'
      : u.protocol === 'https:'
        ? 'https'
        : 'http';
    return { protocol, host: u.hostname, port, source: 'env' };
  } catch {
    return undefined;
  }
}

/** 解析 Windows 注册表 Internet Settings 代理配置。 */
export function parseWindowsRegistryProxy(stdout: string): DetectedSystemProxyEndpoint | undefined {
  const enabledMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
  if (!enabledMatch || Number.parseInt(enabledMatch[1] ?? '0', 16) !== 1) return undefined;
  const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/);
  const raw = serverMatch?.[1]?.trim();
  if (!raw) return undefined;

  // 支持 "127.0.0.1:7897" 或 "http=127.0.0.1:7897;https=127.0.0.1:7897;socks=127.0.0.1:7898"
  const segments = raw.split(';').map((s) => s.trim()).filter(Boolean);
  let target = segments[0] ?? '';
  let protocol: 'http' | 'https' | 'socks5' = 'http';
  for (const seg of segments) {
    if (seg.includes('=')) {
      const [scheme, addr] = seg.split('=', 2);
      const s = (scheme ?? '').trim().toLowerCase();
      if (s === 'http' || s === 'https') {
        target = (addr ?? '').trim();
        protocol = 'http';
        break;
      }
      if (s === 'socks' || s === 'socks5') {
        target = (addr ?? '').trim();
        protocol = 'socks5';
      }
    }
  }
  const clean = target.includes('://') ? target : `${protocol}://${target}`;
  try {
    const u = new URL(clean);
    const port = Number(u.port);
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { protocol, host: u.hostname, port, source: 'windows-registry' };
  } catch {
    return undefined;
  }
}

async function detectEndpoint(): Promise<DetectedSystemProxyEndpoint | undefined> {
  if (process.platform === 'darwin') {
    try {
      // 必须使用绝对路径，防止 GUI 应用或 Native Messaging 宿主最小化 PATH 中缺少 /usr/sbin 导致 ENOENT
      const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], { timeout: 2000 });
      const parsed = parseMacOsScutilProxy(stdout);
      if (parsed) return parsed;
    } catch {
      // 回退到环境变量探测
    }
  } else if (process.platform === 'win32') {
    try {
      const regBin = process.env.SystemRoot
        ? `${process.env.SystemRoot}\\System32\\reg.exe`
        : 'reg';
      const { stdout } = await execFileAsync(
        regBin,
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 2000 },
      );
      const parsed = parseWindowsRegistryProxy(stdout);
      if (parsed) return parsed;
    } catch {
      // 回退到环境变量探测
    }
  }
  return parseEnvSystemProxy(process.env);
}

export function probeTcpPort(
  host: string,
  port: number,
  timeoutMs = 1500,
): Promise<{ reachable: boolean; latencyMs?: number; error?: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (result: { reachable: boolean; latencyMs?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ reachable: true, latencyMs: Math.max(1, Date.now() - started) }));
    socket.once('timeout', () => done({ reachable: false, error: `连接 ${host}:${port} 超时` }));
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const reason = err.code === 'ECONNREFUSED' ? '连接被拒绝，请检查代理软件是否正在运行' : err.message;
      done({ reachable: false, error: reason });
    });
  });
}

/** 探测本机操作系统代理配置与端口可达性（用于前置代理「跟随本机代理」模式）。 */
export async function detectSystemProxy(): Promise<SystemProxyStatus> {
  const checkedAt = new Date().toISOString();
  const endpoint = await detectEndpoint();
  if (!endpoint) {
    return {
      detected: false,
      reachable: false,
      error: '未检测到系统代理，请先开启本机代理软件（如 Clash）的系统代理开关',
      checkedAt,
    };
  }
  const probe = await probeTcpPort(endpoint.host, endpoint.port, 1500);
  return {
    detected: true,
    reachable: probe.reachable,
    protocol: endpoint.protocol,
    host: endpoint.host,
    port: endpoint.port,
    source: endpoint.source,
    latencyMs: probe.latencyMs,
    error: probe.error,
    checkedAt,
  };
}
