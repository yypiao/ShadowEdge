import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createServer } from 'node:net';
import { dump, load } from 'js-yaml';
import type { ClashVergeNode, ProxyCredential } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';

export interface LocalProxyEndpoint {
  protocol: 'http';
  host: '127.0.0.1';
  port: number;
}

export interface MihomoRouteLease {
  endpoint: LocalProxyEndpoint;
  release: () => Promise<void>;
}

interface MihomoRouteManagerOptions {
  configPath: string;
  binaryPath: string;
  dataDir: string;
  startupTimeoutMs?: number;
  argumentsFor?: (home: string) => string[];
}

interface RouteEntry {
  endpoint: LocalProxyEndpoint;
  child: ChildProcess;
  home: string;
  refs: number;
  alive: boolean;
}

type UnknownRecord = Record<string, unknown>;

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function providerError(message: string, cause?: unknown): ShadowEdgeError {
  return new ShadowEdgeError('E_PROXY_PROVIDER_UNAVAILABLE', message, { cause, retryable: true });
}

async function readConfiguration(path: string): Promise<UnknownRecord> {
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    throw providerError('未找到 Clash Verge 配置，请先启动 Clash Verge 并同步订阅', error);
  }
  if (source.length > 16 * 1024 * 1024) throw providerError('Clash Verge 配置过大，无法安全读取');
  let value: unknown;
  try {
    value = load(source);
  } catch (error) {
    throw providerError('Clash Verge 配置格式无法解析', error);
  }
  if (!isRecord(value)) throw providerError('Clash Verge 配置缺少有效内容');
  return value;
}

function nodesFromConfiguration(config: UnknownRecord): UnknownRecord[] {
  if (!Array.isArray(config.proxies)) return [];
  const seen = new Set<string>();
  const nodes: UnknownRecord[] = [];
  for (const value of config.proxies) {
    if (!isRecord(value) || typeof value.name !== 'string' || typeof value.type !== 'string' ||
      !value.name.trim() || value.name.length > 512 || seen.has(value.name)) {
      throw providerError('Clash Verge 节点名称或类型无效');
    }
    seen.add(value.name);
    nodes.push(value);
  }
  return nodes;
}

export async function listClashVergeNodes(configPath: string): Promise<ClashVergeNode[]> {
  return nodesFromConfiguration(await readConfiguration(configPath)).map((node) => ({
    name: node.name as string,
    type: node.type as string,
  }));
}

/** 读取本机 Clash Verge 中指定单节点的完整配置 JSON（不含整份订阅），供加密上云跨机复用。 */
export async function readClashVergeNodeConfig(configPath: string, nodeName: string): Promise<string> {
  const config = await readConfiguration(configPath);
  const node = nodesFromConfiguration(config).find((item) => item.name === nodeName);
  if (!node) {
    throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `Clash Verge 节点「${nodeName}」已不存在，请重新选择`);
  }
  return JSON.stringify(node);
}

function parseNodeConfigJson(nodeConfigJson: string): UnknownRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(nodeConfigJson);
  } catch (error) {
    throw providerError('云端 Clash 节点配置格式无效', error);
  }
  if (!isRecord(parsed) || typeof parsed.name !== 'string' || typeof parsed.type !== 'string' || !parsed.name.trim()) {
    throw providerError('云端 Clash 节点配置缺少有效的 name 或 type 字段');
  }
  return parsed;
}

/** ID 只由节点名派生；服务器、UUID、密码和订阅地址均不进入 ShadowEdge 数据库。 */
export function clashVergeCredential(node: ClashVergeNode): ProxyCredential {
  const digest = createHash('sha256').update(node.name).digest('hex').slice(0, 24);
  return {
    id: `clash-verge-${digest}`,
    orgId: 'local',
    label: `Clash · ${node.name}`,
    protocol: 'http',
    host: '127.0.0.1',
    port: 0,
    provider: 'clash-verge',
    externalRef: node.name,
    tags: ['clash-verge', node.type],
  };
}

async function reservePort(): Promise<number> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法分配本地代理端口');
    return address.port;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function waitForPort(child: ChildProcess, port: number, timeoutMs: number): Promise<void> {
  const started = Date.now();
  let processError: unknown;
  const onError = (error: unknown): void => { processError = error; };
  child.once('error', onError);
  try {
    while (Date.now() - started < timeoutMs) {
      if (processError || !isRunning(child)) {
        throw new Error('Mihomo 进程提前退出', { cause: processError });
      }
      const connected = await new Promise<boolean>((resolve) => {
        const socket = connect({ host: '127.0.0.1', port });
        const done = (value: boolean): void => {
          socket.destroy();
          resolve(value);
        };
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
        socket.setTimeout(300, () => done(false));
      });
      if (connected) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
    }
    throw new Error(`Mihomo 启动等待超时（${timeoutMs}ms）`);
  } finally {
    child.off('error', onError);
  }
}

async function stopEntry(entry: RouteEntry): Promise<void> {
  entry.alive = false;
  if (isRunning(entry.child) && entry.child.pid !== undefined) {
    const exited = new Promise<void>((resolve) => entry.child.once('exit', () => resolve()));
    entry.child.kill('SIGTERM');
    const timeout = setTimeout(() => {
      if (isRunning(entry.child)) entry.child.kill('SIGKILL');
    }, 3000);
    await exited;
    clearTimeout(timeout);
  }
  await rm(entry.home, { recursive: true, force: true });
}

/**
 * 每个节点使用独立的 Mihomo 配置和本地端口；同节点引用计数复用。
 * 配置通过 stdin 交给子进程，订阅凭据不会生成明文 YAML 文件。
 */
export class MihomoRouteManager {
  private readonly routes = new Map<string, RouteEntry>();
  private readonly pending = new Map<string, Promise<RouteEntry>>();
  private closed = false;

  constructor(private readonly options: MihomoRouteManagerOptions) {}

  listNodes(): Promise<ClashVergeNode[]> {
    return listClashVergeNodes(this.options.configPath);
  }

  exportNodeConfig(nodeName: string): Promise<string> {
    return readClashVergeNodeConfig(this.options.configPath, nodeName);
  }

  async acquire(nodeName: string): Promise<MihomoRouteLease> {
    return this.acquireWithKey(nodeName, async () => {
      const config = await readConfiguration(this.options.configPath);
      const node = nodesFromConfiguration(config).find((item) => item.name === nodeName);
      if (!node) throw new ShadowEdgeError('E_PROXY_NOT_FOUND', `Clash Verge 节点「${nodeName}」已不存在，请重新选择`);
      return node;
    });
  }

  /**
   * 直接按云端加密同步下来的单节点 JSON 配置启动独立 Mihomo 路由，
   * 不依赖当前电脑是否安装 Clash Verge 或同步订阅。
   */
  async acquireNodeConfig(routeKey: string, nodeConfigJson: string): Promise<MihomoRouteLease> {
    const node = parseNodeConfigJson(nodeConfigJson);
    const digest = createHash('sha256').update(nodeConfigJson).digest('hex').slice(0, 12);
    const cacheKey = `cloud:${routeKey}:${digest}`;
    return this.acquireWithKey(cacheKey, async () => node);
  }

  private async acquireWithKey(
    cacheKey: string,
    loadNode: () => Promise<UnknownRecord>,
  ): Promise<MihomoRouteLease> {
    if (this.closed) throw providerError('Clash Verge 路由管理器已关闭');
    const existing = this.routes.get(cacheKey);
    if (existing) {
      if (!existing.alive) throw providerError(`Clash 节点路由已退出，请重启环境`);
      existing.refs += 1;
      return this.lease(existing);
    }
    let starting = this.pending.get(cacheKey);
    if (!starting) {
      starting = this.startNode(cacheKey, loadNode);
      this.pending.set(cacheKey, starting);
    }
    let entry: RouteEntry;
    try {
      entry = await starting;
    } finally {
      if (this.pending.get(cacheKey) === starting) this.pending.delete(cacheKey);
    }
    if (this.closed) {
      await stopEntry(entry);
      throw providerError('Clash Verge 路由管理器已关闭');
    }
    const current = this.routes.get(cacheKey);
    if (current) {
      current.refs += 1;
      // 并发启动只保留先登记的实例，多余实例立即回收。
      if (current !== entry) await stopEntry(entry);
      return this.lease(current);
    }
    entry.refs = 1;
    this.routes.set(cacheKey, entry);
    return this.lease(entry);
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.routes.values()];
    this.routes.clear();
    await Promise.all(entries.map((entry) => stopEntry(entry).catch(() => undefined)));
  }

  get activeRouteCount(): number {
    return this.routes.size;
  }

  private lease(entry: RouteEntry): MihomoRouteLease {
    let released = false;
    return {
      endpoint: entry.endpoint,
      release: async () => {
        if (released) return;
        released = true;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs > 0) return;
        for (const [name, route] of this.routes) {
          if (route === entry && route.refs === 0) {
            this.routes.delete(name);
            await stopEntry(entry);
            return;
          }
        }
      },
    };
  }

  private async startNode(
    label: string,
    loadNode: () => Promise<UnknownRecord>,
  ): Promise<RouteEntry> {
    const node = await loadNode();
    const nodeName = String(node.name);
    const binaryPath = resolveMihomoBinaryPath({
      binaryPath: this.options.binaryPath,
      dataDir: this.options.dataDir,
    });
    if (!binaryPath) {
      throw providerError(
        '未找到 Mihomo 内核可执行文件（可内置到客户端 bin 目录、配置 SHADOWEDGE_MIHOMO_BINARY 或安装 Clash Verge）',
      );
    }
    const port = await reservePort();
    const routesDir = join(this.options.dataDir, 'mihomo-routes');
    await mkdir(routesDir, { recursive: true, mode: 0o700 });
    const home = await mkdtemp(join(routesDir, 'route-'));
    const generated = dump({
      'mixed-port': port,
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      mode: 'rule',
      'log-level': 'warning',
      ipv6: false,
      proxies: [node],
      // 固定内部策略名，避免节点名中的逗号或规则语法字符改变路由含义。
      'proxy-groups': [{ name: 'ShadowEdge', type: 'select', proxies: [nodeName] }],
      rules: ['MATCH,ShadowEdge'],
    }, { noRefs: true, lineWidth: -1 });

    const useTempConfigFile = process.platform === 'win32' && !this.options.argumentsFor;
    const tempConfigPath = useTempConfigFile ? join(home, 'config.yaml') : undefined;
    if (tempConfigPath) {
      await writeFile(tempConfigPath, generated, { encoding: 'utf8', mode: 0o600 });
    }

    const args = this.options.argumentsFor
      ? this.options.argumentsFor(home)
      : tempConfigPath
        ? ['-d', home, '-f', tempConfigPath]
        : ['-d', home, '-f', '/dev/stdin'];

    const child = spawn(binaryPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const entry: RouteEntry = {
      endpoint: { protocol: 'http', host: '127.0.0.1', port }, child, home, refs: 0, alive: true,
    };
    child.once('exit', () => { entry.alive = false; });
    child.on('error', () => { entry.alive = false; });
    // 不打印节点日志，避免订阅地址或凭据进入 ShadowEdge 日志，同时防止管道写满。
    child.stdout?.resume();
    child.stderr?.resume();
    try {
      if (!tempConfigPath) {
        if (!child.stdin) throw new Error('Mihomo 配置输入通道不可用');
        child.stdin.on('error', () => undefined);
        child.stdin.end(generated);
      }
      await waitForPort(child, port, this.options.startupTimeoutMs ?? 10_000);
      return entry;
    } catch (error) {
      await stopEntry(entry).catch(() => undefined);
      throw providerError(`Clash 节点「${nodeName || label}」独立路由启动失败`, error);
    }
  }
}

export function defaultClashVergeConfigPath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml');
  }
  if (process.platform === 'linux') {
    const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
    return join(xdg, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml');
  }
  return join(homedir(), 'Library', 'Application Support',
    'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml');
}

export function resolveMihomoBinaryPath(options?: {
  binaryPath?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string | undefined {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const exeName = platform === 'win32' ? 'mihomo.exe' : 'mihomo';
  const candidates: string[] = [];

  if (options?.binaryPath?.trim()) candidates.push(options.binaryPath.trim());
  if (env.SHADOWEDGE_MIHOMO_BINARY?.trim()) candidates.push(env.SHADOWEDGE_MIHOMO_BINARY.trim());
  if (options?.dataDir) {
    candidates.push(join(options.dataDir, 'bin', exeName));
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'bin', exeName));
  }
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(join(dir, exeName));
  }
  if (platform === 'darwin') {
    candidates.push('/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo');
  } else if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
    const localAppData = env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    candidates.push(join(programFiles, 'Clash Verge', 'verge-mihomo.exe'));
    candidates.push(join(localAppData, 'Programs', 'Clash Verge', 'verge-mihomo.exe'));
  } else {
    candidates.push('/usr/bin/verge-mihomo', '/usr/local/bin/mihomo');
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function defaultMihomoBinaryPath(): string {
  return resolveMihomoBinaryPath()
    ?? (process.platform === 'win32'
      ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Clash Verge', 'verge-mihomo.exe')
      : '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo');
}
