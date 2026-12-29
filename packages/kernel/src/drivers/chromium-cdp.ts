import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Page } from 'patchright';
import { createConsoleLogger, encodeShadowEdgeNetworkPolicy, getProfileDisplayName, isTabProxyModeAllowed, networkPolicyForProxyRequired, ShadowEdgeError } from '@shadowedge/core';
import type { BrowserProfile, ProfileProxyStatus, TabNetworkRouting, TabProxyMode } from '@shadowedge/core';
import {
  buildLaunchConfig,
  applyDefaultSitePermissions,
  clearCrashExitMarker,
  ensureNotificationPermissionDefault,
  findFreePort,
  PatchrightDriver,
  readBrowserProcessId,
} from './patchright.js';
import type { KernelDriver, KernelLaunchSpec, NativeProxyRouteDisplay, ResolvedProxy, RunningInstance } from '../driver.js';
import { createKernelLaunchAuthorization, KERNEL_LAUNCH_KEK_ENV } from '../launch-token.js';
import { applyMacDockProfileAppearance } from '../mac-dock-tile.js';
import { ensureProfileBrandedKernelApp } from '../branded-kernel-app.js';
import { installQuitWhenLastWindowClosed } from './last-window-lifecycle.js';
import {
  createBrowserDownloadController,
  downloadArtifactsDir,
  resolveDownloadsDir,
} from '../downloads.js';

export interface ChromiumCdpDriverOptions {
  /** 自构建内核可执行文件路径；缺省读环境变量 SHADOWEDGE_KERNEL_EXECUTABLE。 */
  executablePath?: string | ((profile?: BrowserProfile) => string | undefined);
  /** 内核缺失或启动失败时回退 Patchright（默认 true）。函数形式支持运行时修改配置。 */
  fallbackToPatchright?: boolean | (() => boolean);
  /** 回退驱动替换点（测试注入用，生产缺省 PatchrightDriver）。 */
  fallbackDriver?: KernelDriver;
}

const log = createConsoleLogger({ driver: 'chromium-cdp' });

/**
 * 历史环境若曾被 Google Chrome for Testing（Patchright 回退内核）打开过，
 * 其 Default/Web Data 的 meta 表会被写入 `Is Prepopulated Engines Migration Enabled = 1`。
 * 切回自研 Chromium 156 时会触发 template_url_prepopulate_data_resolver.cc NOTREACHED 崩溃。
 * 启动前将脏标记安全复位为 0（不影响 Cookie 与登录态）。
 */
function sanitizeWebDataForPatchedKernel(userDataDir: string): void {
  const webDataPath = join(userDataDir, 'Default', 'Web Data');
  if (!existsSync(webDataPath)) return;
  const sqliteBin = process.platform === 'darwin' && existsSync('/usr/bin/sqlite3')
    ? '/usr/bin/sqlite3'
    : 'sqlite3';
  try {
    spawnSync(
      sqliteBin,
      [
        '-cmd',
        '.timeout 2000',
        webDataPath,
        "UPDATE meta SET value='0' WHERE key='Is Prepopulated Engines Migration Enabled' AND value!='0';",
      ],
      { stdio: 'ignore', timeout: 3000 },
    );
  } catch {
    // 缺少 sqlite3 CLI 或库未初始化时静默跳过，不阻断正常启动。
  }
}

type NativeProxyRoute = 'primary' | 'backup' | 'partial-backup' | 'failed';

export interface NativeProxyStatusUpdate {
  active: NativeProxyRoute;
  exitIp?: string;
  backupExitStatus?: ProfileProxyStatus['backupExitStatus'];
  hasProxy: boolean;
  primaryLabel?: string;
  primaryAddress?: string;
  backupLabel?: string;
  backupAddress?: string;
}

export function nativeProxyStatusUpdate(
  status: ProfileProxyStatus,
  display: NativeProxyRouteDisplay,
): NativeProxyStatusUpdate {
  return {
    active: status.active === 'unavailable' ? 'failed' : status.active,
    exitIp: status.active === 'backup'
      ? status.routes.find((route) => route.active === 'backup' && route.backupExitIp)?.backupExitIp
      : display.hasProxy && status.active === 'primary' ? display.primaryExitIp : undefined,
    backupExitStatus: status.backupExitStatus,
    hasProxy: display.hasProxy,
    primaryLabel: display.primaryLabel,
    primaryAddress: display.primaryAddress,
    backupLabel: display.backupLabel,
    backupAddress: display.backupAddress,
  };
}

interface ShadowEdgeProxyStatusSession {
  send(
    method: 'Browser.setShadowEdgeProxyStatus',
    params: { authorization: string } & NativeProxyStatusUpdate,
  ): Promise<{ shown: boolean }>;
  send(
    method: 'Browser.getShadowEdgeProxyStatus',
    params: { authorization: string },
  ): Promise<{ visibleCount: number; message: string }>;
}

interface ShadowEdgeNetworkRoutingSession {
  send(
    method: 'Page.setShadowEdgeTabProxyMode',
    params: { authorization: string; mode: TabProxyMode },
  ): Promise<{ mode: TabProxyMode; tabId: number }>;
  send(
    method: 'Page.getShadowEdgeNetworkRouting',
    params: { authorization: string },
  ): Promise<TabNetworkRouting>;
}

export interface NativeTabNetworkRouter {
  set(mode: TabProxyMode): Promise<TabNetworkRouting>;
  inspect(): Promise<TabNetworkRouting>;
  close(): Promise<void>;
}

export function nativeTabRoutingError(error: unknown): ShadowEdgeError {
  if (error instanceof ShadowEdgeError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/direct network access is disabled|direct route is forbidden|proxy is required/i.test(message)) {
    return new ShadowEdgeError(
      'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
      '该环境已配置代理，所有公网网站必须使用代理，不能切换到本地直连',
      { cause: error },
    );
  }
  if (/wasn't found|method not found|unknown method|not supported/i.test(message)) {
    return new ShadowEdgeError(
      'E_KERNEL_CAPABILITY_UNSUPPORTED',
      '当前内核不支持逐 Tab 网络路由；请升级自研内核，原全环境代理策略保持不变',
      { cause: error },
    );
  }
  if (/invalid mode/i.test(message)) {
    return new ShadowEdgeError(
      'E_KERNEL_CAPABILITY_UNSUPPORTED',
      '当前内核不支持所选的 Tab 主备链路模式；请升级自研内核后重试',
      { cause: error },
    );
  }
  if (/selected proxy chain is unavailable/i.test(message)) {
    return new ShadowEdgeError(
      'E_KERNEL_NETWORK_ROUTING_FAILED',
      '所选主备代理链尚未就绪；未切换到另一链路或本地网络',
      { cause: error, retryable: false },
    );
  }
  return new ShadowEdgeError(
    'E_KERNEL_NETWORK_ROUTING_FAILED', '逐 Tab 网络路由控制失败，请重试',
    { cause: error, retryable: true },
  );
}

/** 页面 CDP 会话只由主进程持有；启动令牌不会进入页面或渲染进程。 */
export async function createNativeTabNetworkRouter(
  page: Page,
  authorization: string,
): Promise<NativeTabNetworkRouter> {
  const session = await page.context().newCDPSession(page);
  // SAFETY: 与代理状态会话相同，只交叉扩展自研 Page 域方法，不经过 any。
  const nativeSession = session as CDPSession & ShadowEdgeNetworkRoutingSession;
  let closed = false;
  let queue = Promise.resolve();
  const run = <T>(operation: () => Promise<T>): Promise<T> => {
    const task = queue.then(async () => {
      if (closed) throw new ShadowEdgeError(
        'E_KERNEL_CAPABILITY_UNSUPPORTED', '逐 Tab 网络路由会话已关闭',
      );
      return operation();
    });
    queue = task.then(() => undefined, () => undefined);
    return task;
  };
  return {
    set: (mode) => run(async () => {
      try {
        await nativeSession.send('Page.setShadowEdgeTabProxyMode', { authorization, mode });
        return await nativeSession.send('Page.getShadowEdgeNetworkRouting', { authorization });
      } catch (error) {
        throw nativeTabRoutingError(error);
      }
    }),
    inspect: () => run(async () => {
      try {
        return await nativeSession.send('Page.getShadowEdgeNetworkRouting', { authorization });
      } catch (error) {
        throw nativeTabRoutingError(error);
      }
    }),
    close: async () => {
      if (closed) return;
      closed = true;
      await queue.catch(() => undefined);
      await session.detach().catch(() => undefined);
    },
  };
}

interface NativeProxyStatusUpdater {
  update(status: ProfileProxyStatus): Promise<boolean>;
  inspect(): Promise<{ visibleCount: number; message: string }>;
  close(): Promise<void>;
}

/** 独立接缝便于契约测试；业务页面永远接触不到 Browser 域 CDP 会话。 */
export async function createNativeProxyStatusUpdater(
  context: BrowserContext,
  authorization: string,
  display: NativeProxyRouteDisplay,
): Promise<NativeProxyStatusUpdater | undefined> {
  const browser = context.browser();
  if (!browser) return undefined;
  const session = await browser.newBrowserCDPSession();
  // SAFETY: Patchright 的协议类型只覆盖上游 CDP；此处仅扩展自研内核已实现的单一方法，
  // 保留 CDPSession 其余类型与运行时对象，不经过 any 或双重断言。
  const nativeSession = session as CDPSession & ShadowEdgeProxyStatusSession;
  let closed = false;
  let queue = Promise.resolve();
  const update = (status: ProfileProxyStatus): Promise<boolean> => {
    const task = queue.then(async () => {
      if (closed) return false;
      const result = await nativeSession.send('Browser.setShadowEdgeProxyStatus', {
        authorization,
        ...nativeProxyStatusUpdate(status, display),
      });
      return result.shown;
    });
    queue = task.then(() => undefined, () => undefined);
    return task;
  };
  const inspect = (): Promise<{ visibleCount: number; message: string }> => {
    const task = queue.then(async () => {
      if (closed) return { visibleCount: 0, message: '' };
      return nativeSession.send('Browser.getShadowEdgeProxyStatus', { authorization });
    });
    queue = task.then(() => undefined, () => undefined);
    return task;
  };
  return {
    update,
    inspect,
    close: async () => {
      if (closed) return;
      closed = true;
      await queue.catch(() => undefined);
      await session.detach().catch(() => undefined);
    },
  };
}

function redactLaunchError(error: Error): string {
  return error.message.replace(
    /--shadowedge-launch-token=\S+/g,
    '--shadowedge-launch-token=[redacted]',
  );
}

/**
 * 解析自构建内核路径。不存在视为未就绪（返回 undefined 走回退），
 * 不允许拿着坏路径去启动再失败——回退决策必须发生在启动前。
 */
export function resolveKernelExecutable(
  explicit?: string | ((profile?: BrowserProfile) => string | undefined),
  profile?: BrowserProfile,
): string | undefined {
  const configured = typeof explicit === 'function' ? explicit(profile) : explicit;
  const candidate = configured ?? process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
  if (!candidate) return undefined;
  return existsSync(candidate) ? candidate : undefined;
}

export function browserChildEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => {
      // 本机数据 KEK 只允许存在于 Electron 主进程，绝不继承给业务浏览器。
      return entry[0] !== 'SHADOWEDGE_KEK' && typeof entry[1] === 'string';
    }),
  );
}

/** 画像序列化为 base64-JSON，与内核 0001 补丁的校验口径（base64 + JSON 对象）一致。 */
export function encodeFingerprintPortrait(spec: KernelLaunchSpec): string {
  return Buffer.from(JSON.stringify(spec.profile.fingerprint), 'utf8').toString('base64');
}

/**
 * 旧内核只有 --window-name 同时控制环境名和直连菜单。代理环境改用新开关后，
 * 旧内核会隐藏整个路由控件，新内核仍显示环境名和锁定后的代理状态。
 */
export function replaceWindowNameWithProxyLabel(args: readonly string[], profileName: string): string[] {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith('--window-name=')) continue;
    if (arg === '--window-name') {
      index += 1;
      continue;
    }
    filtered.push(arg);
  }
  filtered.push(`--shadowedge-window-label=${profileName}`);
  return filtered;
}

function localRelayPort(server: string): number {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new ShadowEdgeError('E_INTERNAL', '本机代理中继地址无效');
  }
  const port = Number(url.port || '80');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !port
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ShadowEdgeError('E_INTERNAL', '本机代理中继必须是无认证、无路径的回环 HTTP 地址');
  }
  return port;
}

/** 端口由内核网络层读取；缺失或被篡改时锁定链路会失败闭合，而不是回落自动/直连。 */
export function proxyChainLaunchArgs(chainServers?: ResolvedProxy['chainServers']): string[] {
  if (!chainServers) return [];
  return [
    `--shadowedge-primary-proxy-port=${localRelayPort(chainServers.primary)}`,
    `--shadowedge-backup-proxy-port=${localRelayPort(chainServers.backup)}`,
  ];
}

/**
 * 自研 Chromium 内核驱动（T13）。
 * 复用 Patchright 的启动参数/上下文组装（同一套画像来源），差异只在：
 * 1. executablePath 指向自构建内核；2. 追加 --shadowedge-fingerprint 画像入口。
 * JS 注入层暂保留：C++ 层目前只覆盖 webdriver，其余维度等 T14/T15 下沉后让位。
 */
export class ChromiumCdpDriver implements KernelDriver {
  readonly name = 'chromium-cdp';

  constructor(private readonly opts: ChromiumCdpDriverOptions = {}) {}

  async launch(spec: KernelLaunchSpec): Promise<RunningInstance> {
    const resolvedExecutable = resolveKernelExecutable(this.opts.executablePath, spec.profile);
    const executablePath = resolvedExecutable
      ? ensureProfileBrandedKernelApp(resolvedExecutable, spec.profile)
      : undefined;
    if (!executablePath) {
      return this.launchFallback(spec, 'kernel executable not found');
    }

    const cdpPort = spec.options.remoteDebugging ? await findFreePort() : undefined;
    // 内核模式保留原生 Worker 构造器：0003/0008 把同一脚本送进所有 Worker 作用域。
    const { contextOptions, injectionScript, ignoredDefaultArgs } = buildLaunchConfig(
      spec,
      cdpPort,
      {
        serviceWorker: 'kernel',
        // 0004/0005 已下沉 Screen/WebGL/Audio；Canvas 保留 JS，见 ADR 0005。
        coveredByKernel: ['screen', 'webgl', 'audio'],
      },
      true,
    );
    const userDataDir = spec.profile.storage.userDataDir;
    const artifactsDir = downloadArtifactsDir(userDataDir);
    const proxyRequired = Boolean(spec.profile.proxyId);
    const launchArgs = proxyRequired
      ? replaceWindowNameWithProxyLabel(contextOptions.args, getProfileDisplayName(spec.profile))
      : contextOptions.args;
    const authorization = createKernelLaunchAuthorization(spec.profile.id);
    const environment = browserChildEnvironment(process.env);
    mkdirSync(userDataDir, { recursive: true });
    ensureNotificationPermissionDefault(userDataDir);
    clearCrashExitMarker(userDataDir);
    sanitizeWebDataForPatchedKernel(userDataDir);

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        ...contextOptions,
        // 保留旧内核的原生提示回退；新内核使用右上角线路控件，不再展示 InfoBar。
        ignoreDefaultArgs: [...ignoredDefaultArgs, '--disable-infobars'],
        args: [
          ...launchArgs,
          ...proxyChainLaunchArgs(spec.proxy?.chainServers),
          `--shadowedge-fingerprint=${encodeFingerprintPortrait(spec)}`,
          `--shadowedge-network-policy=${encodeShadowEdgeNetworkPolicy(
            networkPolicyForProxyRequired(proxyRequired),
          )}`,
          `--shadowedge-launch-token=${authorization.token}`,
          // 全 Worker 作用域的注入载体（0003/0008 在 Worker 自身脚本前求值）。
          `--shadowedge-init-script=${Buffer.from(injectionScript, 'utf8').toString('base64')}`,
        ],
        executablePath,
        env: { ...environment, [KERNEL_LAUNCH_KEK_ENV]: authorization.kekHex },
        downloadsPath: artifactsDir,
      });
    } catch (error) {
      const reason = redactLaunchError(error as Error);
      if (this.fallbackDisabled()) {
        throw new ShadowEdgeError('E_KERNEL_LAUNCH_FAILED', `自研内核启动失败: ${reason}`, {
          retryable: true,
          // Patchright 的原始启动错误包含完整命令行，不能把密文令牌留在 cause 中。
          cause: new Error(reason),
        });
      }
      return this.launchFallback(spec, `kernel launch failed: ${reason}`);
    }
    await applyDefaultSitePermissions(context, Boolean(spec.profile.fingerprint.geolocation));
    let downloads;
    try {
      downloads = await createBrowserDownloadController(context, {
        normalDir: resolveDownloadsDir(spec.downloadsDir),
        artifactsDir,
      });
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }
    const lastWindowLifecycle = installQuitWhenLastWindowClosed(context);
    await context.addInitScript({ content: injectionScript });
    await applyMacDockProfileAppearance(context, spec.profile);
    const nativeProxyStatus = await createNativeProxyStatusUpdater(context, authorization.token, spec.routeDisplay)
      .catch(() => undefined);
    const routers = new Map<Page, Promise<NativeTabNetworkRouter>>();
    const routerFor = (page: Page): Promise<NativeTabNetworkRouter> => {
      const existing = routers.get(page);
      if (existing) return existing;
      const pending = createNativeTabNetworkRouter(page, authorization.token);
      routers.set(page, pending);
      void pending.catch(() => {
        if (routers.get(page) === pending) routers.delete(page);
      });
      return pending;
    };
    const showNativeRouting = async (page: Page): Promise<void> => {
      await (await routerFor(page)).inspect();
    };
    // 新 Tab 创建后同步一次原生路由状态，确保紧凑控件与当前页面一致。
    const onPage = (page: Page): void => {
      void showNativeRouting(page).catch(() => undefined);
    };
    context.on('page', onPage);
    await Promise.all(context.pages().map((page) => showNativeRouting(page).catch(() => undefined)));
    return {
      profileId: spec.profile.id,
      pid: await readBrowserProcessId(context),
      wsEndpoint: cdpPort ? `http://127.0.0.1:${cdpPort}` : undefined,
      startedAt: new Date().toISOString(),
      kernelUsed: this.name,
      onExit: (listener) => context.on('close', listener),
      getContext: () => context,
      updateNativeProxyStatus: nativeProxyStatus?.update,
      inspectNativeProxyStatus: nativeProxyStatus?.inspect,
      setTabProxyMode: async (page, mode) => {
        if (!isTabProxyModeAllowed(mode, proxyRequired)) {
          throw new ShadowEdgeError(
            'E_KERNEL_NETWORK_DIRECT_FORBIDDEN',
            '该环境已配置代理，所有公网网站必须使用代理，不能切换到本地直连',
          );
        }
        try {
          return await (await routerFor(page)).set(mode);
        } catch (error) {
          throw nativeTabRoutingError(error);
        }
      },
      inspectTabNetworkRouting: async (page) => {
        try {
          return await (await routerFor(page)).inspect();
        } catch (error) {
          throw nativeTabRoutingError(error);
        }
      },
      openDownloadsPage: downloads.openDownloadsPage,
      withArtifactDownloads: downloads.withArtifacts,
      close: async () => {
        lastWindowLifecycle.deactivate();
        context.off('page', onPage);
        await Promise.all([...routers.values()].map(async (pending) => {
          const router = await pending.catch(() => undefined);
          await router?.close();
        }));
        await nativeProxyStatus?.close();
        await downloads.close();
        await context.close().catch(() => undefined);
      },
    };
  }

  private fallbackDisabled(): boolean {
    return typeof this.opts.fallbackToPatchright === 'function'
      ? !this.opts.fallbackToPatchright()
      : this.opts.fallbackToPatchright === false;
  }

  /** 回退路径：委托 Patchright，并在实例上显式标记 kernelUsed，禁止静默降级。 */
  protected async launchFallback(spec: KernelLaunchSpec, reason: string): Promise<RunningInstance> {
    if (this.fallbackDisabled()) {
      throw new ShadowEdgeError('E_KERNEL_LAUNCH_FAILED', `自研内核不可用且回退已禁用: ${reason}`, {
        details: { reason },
      });
    }
    const fallback = this.opts.fallbackDriver ?? new PatchrightDriver();
    log.warn('回退 Patchright 驱动', {
      reason,
      profileId: spec.profile.id,
      fallback: fallback.name,
    });
    const instance = await fallback.launch(spec);
    instance.kernelUsed = fallback.name;
    return instance;
  }
}
