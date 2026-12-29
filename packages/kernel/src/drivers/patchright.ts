import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { chromium, type BrowserContext, type CDPSession } from 'patchright';
import { createConsoleLogger, getProfileDisplayName, ShadowEdgeError } from '@shadowedge/core';
import {
  buildClientHintHeaders,
  buildInjectionScript,
  type InjectionOptions,
} from '@shadowedge/fingerprint';
import type { KernelDriver, KernelLaunchSpec, RunningInstance } from '../driver.js';
import { applyMacDockProfileAppearance } from '../mac-dock-tile.js';
import { installQuitWhenLastWindowClosed } from './last-window-lifecycle.js';
import {
  createBrowserDownloadController,
  downloadArtifactsDir,
  resolveDownloadsDir,
} from '../downloads.js';

/** T0 实验结论：禁止非代理 UDP，否则 WebRTC 泄漏真实出口 IP。 */
const WEBRTC_POLICY_FLAG = '--force-webrtc-ip-handling-policy=disable_non_proxied_udp';

// Patchright/Playwright 的默认禁用项；升级 patchright 时需同步这份清单。
// 不能直接保留其中的 HttpsUpgrades：Chromium 156 桌面端的无协议网址升级已依赖它。
const PATCHRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'HttpsUpgrades',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'BlockOriginHeaderModificationOnRedirect',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'Translate',
  'AutoDeElevate',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
] as const;

const PATCHRIGHT_DISABLE_FEATURES_ARG = `--disable-features=${PATCHRIGHT_DISABLED_FEATURES.join(',')}`;
const AUTOMATION_CONTROLLED_ARG = '--disable-blink-features=AutomationControlled';
const SHADOWEDGE_DISABLE_FEATURES_ARG = `--disable-features=${PATCHRIGHT_DISABLED_FEATURES.filter(
  (feature) => feature !== 'HttpsUpgrades',
).join(',')}`;

const permissionLog = createConsoleLogger({ driver: 'site-permissions' });
const CONTENT_SETTING_ALLOW = 1;
const CONTENT_SETTING_BLOCK = 2;
const CONTENT_SETTING_ASK = 3;

type JsonRecord = Record<string, unknown>;

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 内核默认把通知设为阻止，导致网站连询问机会都没有。
 * 仅在用户尚未选择全局默认值时恢复“询问”；逐站点的允许/禁止例外始终保留。
 */
export function ensureNotificationPermissionDefault(userDataDir: string): void {
  const preferencesPath = join(userDataDir, 'Default', 'Preferences');
  try {
    const parsed: unknown = existsSync(preferencesPath)
      ? JSON.parse(readFileSync(preferencesPath, 'utf8'))
      : {};
    if (!isJsonRecord(parsed)) return;

    const profile = isJsonRecord(parsed.profile) ? parsed.profile : {};
    const defaults = isJsonRecord(profile.default_content_setting_values)
      ? profile.default_content_setting_values
      : {};
    const notificationDefault = defaults.notifications;
    if (
      notificationDefault === CONTENT_SETTING_ALLOW
      || notificationDefault === CONTENT_SETTING_BLOCK
      || notificationDefault === CONTENT_SETTING_ASK
    ) {
      return;
    }

    defaults.notifications = CONTENT_SETTING_ASK;
    profile.default_content_setting_values = defaults;
    parsed.profile = profile;
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(preferencesPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
  } catch (error) {
    // 偏好文件损坏或不可写时不阻断启动；用户仍可在浏览器网站设置中调整。
    permissionLog.warn('通知权限默认值初始化失败', { error: String(error) });
  }
}

/**
 * 实例异常退出（崩溃、强杀等）会在 Default/Preferences 留下 `exit_type: "Crashed"` 或
 * `exited_cleanly: false`，导致下次启动弹出 Chromium 原生“Restore pages?”气泡。
 * 标签页恢复已由 JueJie 自行编排，启动前复位崩溃标记以避免多余弹窗干扰。
 */
export function clearCrashExitMarker(userDataDir: string): void {
  const preferencesPath = join(userDataDir, 'Default', 'Preferences');
  if (!existsSync(preferencesPath)) return;
  try {
    const parsed: unknown = JSON.parse(readFileSync(preferencesPath, 'utf8'));
    if (!isJsonRecord(parsed) || !isJsonRecord(parsed.profile)) return;

    const profile = parsed.profile;
    let changed = false;
    if (profile.exit_type === 'Crashed') {
      profile.exit_type = 'Normal';
      changed = true;
    }
    if (profile.exited_cleanly === false) {
      profile.exited_cleanly = true;
      changed = true;
    }
    if (!changed) return;

    writeFileSync(preferencesPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
  } catch (error) {
    // 偏好文件损坏或不可写时不阻断启动；仍由 --hide-crash-restore-bubble 兜底抑制弹窗。
    permissionLog.warn('崩溃退出标记复位失败', { error: String(error) });
  }
}

/**
 * Browser.grantPermissions 的语义是“授予列出的权限并拒绝其他全部权限”，
 * 不能用于常规启动，否则通知会被剪贴板授权连带拒绝。这里改为逐项设置。
 */
export async function applyDefaultSitePermissions(
  context: BrowserContext,
  geolocationEnabled: boolean,
): Promise<void> {
  const permissionNames = ['clipboard-write', ...(geolocationEnabled ? ['geolocation'] : [])];
  let session: CDPSession | undefined;
  try {
    const page = context.pages()[0] ?? await context.newPage();
    session = await context.newCDPSession(page);
    for (const name of permissionNames) {
      try {
        await session.send('Browser.setPermission', {
          permission: { name },
          setting: 'granted',
        });
      } catch (error) {
        permissionLog.warn('站点权限初始化失败', { permission: name, error: String(error) });
      }
    }
  } catch (error) {
    permissionLog.warn('无法建立站点权限控制会话', { error: String(error) });
  } finally {
    await session?.detach().catch(() => undefined);
  }
}

/** 探测一个空闲本地端口供 CDP 使用。 */
export async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** 组装持久化上下文的启动参数与上下文选项。独立导出以便单测覆盖，不必真开浏览器。 */
export function buildLaunchConfig(
  spec: KernelLaunchSpec,
  cdpPort?: number,
  injectOpts?: InjectionOptions,
  nativeUserAgent = false,
) {
  const fp = spec.profile.fingerprint;

  if (spec.options.headless) {
    // T0 实验结论：headless 被 CreepJS 以 94% 置信度识别，业务环境一律 headed。
    throw new ShadowEdgeError(
      'E_KERNEL_LAUNCH_FAILED',
      '业务环境禁止 headless 启动（可被探针识别）',
      {
        details: { profileId: spec.profile.id },
      },
    );
  }

  const args = [
    SHADOWEDGE_DISABLE_FEATURES_ARG,
    WEBRTC_POLICY_FLAG,
    // QUIC 不走 HTTP/SOCKS5 代理的 TCP 通道，禁用防止流量绕过代理出口。
    '--disable-quic',
    // 实例恢复由 JueJie 统一编排，关闭 Chromium 原生异常退出“Restore pages?”提示气泡。
    '--hide-crash-restore-bubble',
    `--window-size=${fp.screen.width},${fp.screen.height}`,
    // 使用 Chromium 原生窗口命名，在窗口控制区固定显示环境名，网页标题不能覆盖。
    `--window-name=${getProfileDisplayName(spec.profile)}`,
    ...(cdpPort ? [`--remote-debugging-port=${cdpPort}`] : []),
    ...(spec.options.extraArgs ?? []),
    // 自研内核从启动参数提供 UA；不能再把 UA 交给 Playwright 推导 UA-CH。
    ...(nativeUserAgent ? [`--user-agent=${fp.userAgent}`] : []),
  ];

  const contextOptions = {
    headless: false,
    // Patchright 默认追加 --no-sandbox；桌面业务浏览器必须保留 Chromium 进程沙箱。
    chromiumSandbox: true,
    args,
    // 保留 locale 初始化会让 Playwright 发送空 UA 覆盖；Chromium 将空值视为
    // 不覆盖 UA，因此这里可安全避开它根据 "Intel Mac OS X" 推导的 x86/14_6
    // 元数据。自研内核的 0007 补丁继续提供完整且与画像一致的 UA-CH。
    userAgent: nativeUserAgent ? undefined : fp.userAgent,
    // HTTP Client Hints 不受 addInitScript 影响，必须与画像同步覆盖。
    extraHTTPHeaders: buildClientHintHeaders(fp),
    locale: fp.languages[0] ?? 'en-US',
    timezoneId: fp.timezone,
    // 禁用固定 viewport 仿真：窗口缩放和全屏必须产生真实的 innerWidth/innerHeight。
    // 初始窗口仍由 --window-size 按画像设置；screen 继续由内核保持稳定。
    viewport: null,
    // null viewport 不允许同时设置设备指标仿真；DPR 继续由主世界注入保持稳定。
    deviceScaleFactor: undefined,
    geolocation: fp.geolocation
      ? {
          latitude: fp.geolocation.latitude,
          longitude: fp.geolocation.longitude,
          accuracy: fp.geolocation.accuracy,
        }
      : undefined,
    proxy: spec.proxy
      ? { server: spec.proxy.server, username: spec.proxy.username, password: spec.proxy.password }
      : undefined,
  };

  return {
    args,
    contextOptions,
    ignoredDefaultArgs: [PATCHRIGHT_DISABLE_FEATURES_ARG, AUTOMATION_CONTROLLED_ARG],
    injectionScript: buildInjectionScript(fp, {
      ...injectOpts,
      algorithmVersion: spec.profile.injectionVersion,
      // 该 Blink 开关会触发 Chromium 的“不支持的命令行参数”提示。
      // webdriver 改由内核补丁或主世界注入统一隐藏。
      maskWebdriver: true,
    }),
  };
}

/** 从 browser target 获取真实主进程 PID；失败时省略，不再返回虚假的 0。 */
export async function readBrowserProcessId(context: BrowserContext): Promise<number | undefined> {
  const browser = context.browser();
  if (!browser) return undefined;
  let session: CDPSession | undefined;
  try {
    session = await browser.newBrowserCDPSession();
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    return processInfo.find((process) => process.type === 'browser')?.id;
  } catch {
    return undefined;
  } finally {
    await session?.detach().catch(() => undefined);
  }
}

/** Patchright 主驱动（ADR 0004 方案 A）：持久化目录隔离 + 主世界确定性指纹注入。 */
export class PatchrightDriver implements KernelDriver {
  readonly name = 'patchright-chromium';

  async launch(spec: KernelLaunchSpec): Promise<RunningInstance> {
    const cdpPort = spec.options.remoteDebugging ? await findFreePort() : undefined;
    const { contextOptions, injectionScript, ignoredDefaultArgs } = buildLaunchConfig(
      spec,
      cdpPort,
    );
    const userDataDir = spec.profile.storage.userDataDir;
    const artifactsDir = downloadArtifactsDir(userDataDir);
    mkdirSync(userDataDir, { recursive: true });
    ensureNotificationPermissionDefault(userDataDir);
    clearCrashExitMarker(userDataDir);

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        ...contextOptions,
        ignoreDefaultArgs: ignoredDefaultArgs,
        downloadsPath: artifactsDir,
      });
    } catch (error) {
      throw new ShadowEdgeError(
        'E_KERNEL_LAUNCH_FAILED',
        `内核启动失败: ${(error as Error).message}`,
        {
          retryable: true,
          cause: error,
        },
      );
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

    const pid = await readBrowserProcessId(context);
    const startedAt = new Date().toISOString();

    return {
      profileId: spec.profile.id,
      pid,
      wsEndpoint: cdpPort ? `http://127.0.0.1:${cdpPort}` : undefined,
      startedAt,
      onExit: (listener) => context.on('close', listener),
      getContext: () => context,
      openDownloadsPage: downloads.openDownloadsPage,
      withArtifactDownloads: downloads.withArtifacts,
      close: async () => {
        lastWindowLifecycle.deactivate();
        await downloads.close();
        await context.close().catch(() => undefined);
      },
    };
  }
}
