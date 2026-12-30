import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  accessSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BRAND, ShadowEdgeError } from '@shadowedge/core';
import {
  clearCrashExitMarker,
  createKernelLaunchAuthorization,
  KERNEL_LAUNCH_KEK_ENV,
} from '@shadowedge/kernel';
import { rebrandAppLocalePaks } from './pak-rebrand.js';
import { resolveDaemonPaths, type DaemonPaths } from './paths.js';

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const CODESIGN = '/usr/bin/codesign';
const XATTR = '/usr/bin/xattr';

export interface ConsoleBrowserLaunchOptions {
  consoleUrl: string;
  extensionDir: string;
  dataDir?: string;
  paths?: DaemonPaths;
  executablePath?: string;
  remoteDebuggingPort?: number;
  detached?: boolean;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface LaunchedConsoleBrowser {
  pid: number | undefined;
  executablePath: string;
  userDataDir: string;
  consoleUrl: string;
  child: ChildProcess;
}

function isUsableExecutable(filePath: string | undefined): filePath is string {
  if (!filePath) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function replacePlistString(plist: string, key: string, value: string): string {
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
  if (!pattern.test(plist)) return `${plist}\n<key>${key}</key>\n<string>${value}</string>\n`;
  return plist.replace(pattern, `$1${value}$2`);
}

function escapePlistValue(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function resolveBrandIcnsPath(): string | undefined {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, '../assets/brand/icon.icns'),
    resolve(currentDir, '../../desktop/assets/brand/icon.icns'),
  ];
  return candidates.find((p) => existsSync(p));
}

/**
 * 为 macOS 主控浏览器创建品牌化 APFS CoW .app 壳（零额外磁盘占用）：
 * 替换 Dock 图标（app.icns）与 CFBundleDisplayName，使系统菜单栏、Dock 图标与切换器
 * 统一展示当前品牌（如「钧界 JueJie」），不暴露底层引擎名称。
 */
function ensureBrandedConsoleApp(executablePath: string, consoleUserDataDir: string): string {
  if (process.platform !== 'darwin') return executablePath;
  const executable = resolve(executablePath);
  const macOsDir = dirname(executable);
  const contentsDir = dirname(macOsDir);
  const sourceApp = dirname(contentsDir);
  if (
    basename(macOsDir) !== 'MacOS' ||
    basename(contentsDir) !== 'Contents' ||
    basename(sourceApp) !== 'Chromium.app'
  ) {
    return executablePath;
  }

  try {
    const bundleRoot = join(consoleUserDataDir, '.juejie-console-app');
    const appPath = join(bundleRoot, `${DEFAULT_BRAND.nameEn}.app`);
    const appContents = join(appPath, 'Contents');
    const appMacOs = join(appContents, 'MacOS');
    const targetExecutable = join(appMacOs, 'Chromium');

    rmSync(bundleRoot, { recursive: true, force: true });
    mkdirSync(bundleRoot, { recursive: true });

    let clone = spawnSync('/bin/cp', ['-cR', sourceApp, appPath], { stdio: 'ignore' });
    if (clone.error || clone.status !== 0) {
      rmSync(appPath, { recursive: true, force: true });
      clone = spawnSync('/bin/cp', ['-R', sourceApp, appPath], { stdio: 'ignore' });
    }
    if (clone.error || clone.status !== 0) return executablePath;

    const icnsPath = resolveBrandIcnsPath();
    if (icnsPath) {
      const targetIcns = join(appContents, 'Resources', 'app.icns');
      rmSync(targetIcns, { force: true });
      copyFileSync(icnsPath, targetIcns);
      // macOS 15+ 若存在 CFBundleIconName + Assets.car 会优先渲染底层蓝色引擎图标而忽略 app.icns。
      rmSync(join(appContents, 'Resources', 'Assets.car'), { force: true });
    }

    const plist = readFileSync(join(contentsDir, 'Info.plist'), 'utf8').replace(
      /<key>CFBundleIconName<\/key>\s*<string>[^<]*<\/string>\s*/g,
      '',
    );
    const brandedPlist = [
      ['CFBundleName', DEFAULT_BRAND.displayName],
      ['CFBundleDisplayName', DEFAULT_BRAND.displayName],
      ['CFBundleIdentifier', 'com.tonghulu.console.browser'],
    ].reduce(
      (current, [key, value]) => replacePlistString(current, key, escapePlistValue(value)),
      plist,
    );
    const targetPlist = join(appContents, 'Info.plist');
    rmSync(targetPlist, { force: true });
    writeFileSync(targetPlist, brandedPlist, 'utf8');

    // 将菜单栏下拉项（关于/隐藏/退出）与内部产品名同步替换为当前品牌变量。
    rebrandAppLocalePaks(appPath, DEFAULT_BRAND);

    const sign = spawnSync(CODESIGN, ['--force', '--sign', '-', '--timestamp=none', appPath], {
      stdio: 'ignore',
    });
    if (sign.error || sign.status !== 0) return executablePath;

    if (existsSync(XATTR)) {
      spawnSync(XATTR, ['-dr', 'com.apple.quarantine', appPath], { stdio: 'ignore' });
    }

    if (existsSync(LSREGISTER)) {
      spawnSync(LSREGISTER, ['-f', appPath], { stdio: 'ignore' });
    }
    return targetExecutable;
  } catch {
    return executablePath;
  }
}

export function defaultWorkspaceKernelCandidates(): string[] {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  if (process.platform === 'darwin') {
    return [
      '/Volumes/ChromiumBuild/chromium/src/out/ShadowEdge/Chromium.app/Contents/MacOS/Chromium',
      resolve(currentDir, '../../desktop/build/kernel/Chromium.app/Contents/MacOS/Chromium'),
      resolve(currentDir, '../../../apps/desktop/build/kernel/Chromium.app/Contents/MacOS/Chromium'),
    ];
  }
  const bin = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
  return [
    resolve(currentDir, '../../desktop/build/kernel', bin),
    resolve(currentDir, '../../../apps/desktop/build/kernel', bin),
  ];
}

function resolveConfiguredOrManagedKernelExecutable(
  dataDir: string,
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (isUsableExecutable(explicit)) return resolve(explicit);
  if (isUsableExecutable(env.SHADOWEDGE_KERNEL_EXECUTABLE)) {
    return resolve(env.SHADOWEDGE_KERNEL_EXECUTABLE);
  }

  const runtimeCfgPath = join(dataDir, 'kernel-runtime.json');
  if (existsSync(runtimeCfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(runtimeCfgPath, 'utf8')) as {
        executablePath?: unknown;
      };
      if (typeof parsed.executablePath === 'string' && isUsableExecutable(parsed.executablePath)) {
        return resolve(parsed.executablePath);
      }
    } catch {
      // ignore corrupted config and continue fallback
    }
  }

  const currentKernel =
    process.platform === 'darwin'
      ? join(dataDir, 'kernels', 'current', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
      : join(
          dataDir,
          'kernels',
          'current',
          process.platform === 'win32' ? 'chrome.exe' : 'chrome',
        );
  if (isUsableExecutable(currentKernel)) return currentKernel;

  return undefined;
}

/**
 * 仅当未配置显式环境变量、kernel-runtime.json 与受管 kernels/current 时，
 * 回退发现仓库内暂存或外置构建盘的本地内核，避免覆盖已安装的受管版本。
 */
export function resolveFallbackWorkspaceKernelExecutable(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackCandidates: readonly string[] = defaultWorkspaceKernelCandidates(),
): string | undefined {
  if (resolveConfiguredOrManagedKernelExecutable(dataDir, undefined, env)) {
    return undefined;
  }
  for (const candidate of fallbackCandidates) {
    if (isUsableExecutable(candidate)) return resolve(candidate);
  }
  return undefined;
}

export function resolveConsoleChromiumExecutable(
  dataDir: string,
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackCandidates: readonly string[] = defaultWorkspaceKernelCandidates(),
): string {
  const configured = resolveConfiguredOrManagedKernelExecutable(dataDir, explicit, env);
  if (configured) return configured;

  for (const candidate of fallbackCandidates) {
    if (isUsableExecutable(candidate)) return resolve(candidate);
  }

  throw new ShadowEdgeError(
    'E_KERNEL_NOT_INSTALLED',
    `未找到可用的${DEFAULT_BRAND.kernelNameZh}；请先配置 SHADOWEDGE_KERNEL_EXECUTABLE 或安装受管内核`,
  );
}

/**
 * 直接启动品牌化自研安全内核作为主控浏览器（无 Electron）。
 * 强制附带：
 * 1. --use-mock-keychain（遵守 macOS Safe Storage 基线，避免 Keychain 反复弹窗）；
 * 2. Patch 0009 短期启动授权令牌（--shadowedge-launch-token + SHADOWEDGE_LAUNCH_KEK）；
 * 3. 独立 console-browser 用户目录，与各店铺隔离设备 userDataDir 完全隔离；
 * 4. 官方内置 MV3 扩展（--load-extension）通过 Native Messaging 对接 Local Daemon。
 */
/**
 * 当内置 MV3 扩展文件（manifest.json / background.js / bridge 脚本）发生变化时，
 * 清理 console-browser 的 Service Worker ScriptCache，避免 Chromium 升级后仍继续运行旧版缓存的 background.js。
 * 未变化时不动缓存，保持冷启动事件注册完整。
 */
function syncConsoleExtensionCache(consoleUserDataDir: string, extensionDir: string): void {
  const trackedFiles = ['manifest.json', 'background.js', 'content-bridge.js', 'page-bridge.js'];
  const hash = createHash('sha256');
  for (const rel of trackedFiles) {
    const filePath = join(extensionDir, rel);
    if (existsSync(filePath)) {
      hash.update(rel);
      hash.update('\0');
      hash.update(readFileSync(filePath));
      hash.update('\0');
    }
  }
  const digest = hash.digest('hex');
  const stampPath = join(consoleUserDataDir, '.juejie-extension-hash');
  const prev = existsSync(stampPath) ? readFileSync(stampPath, 'utf8').trim() : '';
  if (prev === digest) return;

  rmSync(join(consoleUserDataDir, 'Default', 'Service Worker'), { recursive: true, force: true });
  writeFileSync(stampPath, `${digest}\n`, 'utf8');
}

export function launchConsoleChromium(
  options: ConsoleBrowserLaunchOptions,
): LaunchedConsoleBrowser {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveDaemonPaths(options.dataDir);
  const rawExecutable = resolveConsoleChromiumExecutable(
    paths.dataDir,
    options.executablePath,
    env,
  );
  const extensionDir = resolve(options.extensionDir);
  if (!existsSync(join(extensionDir, 'manifest.json'))) {
    throw new ShadowEdgeError('E_INTERNAL', `官方内置扩展目录无效: ${extensionDir}`);
  }

  mkdirSync(paths.consoleUserDataDir, { recursive: true });
  clearCrashExitMarker(paths.consoleUserDataDir);
  syncConsoleExtensionCache(paths.consoleUserDataDir, extensionDir);
  const executablePath = ensureBrandedConsoleApp(rawExecutable, paths.consoleUserDataDir);
  const authorization = createKernelLaunchAuthorization('juejie-console-shell');

  const args: string[] = [
    `--user-data-dir=${paths.consoleUserDataDir}`,
    '--use-mock-keychain',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--load-extension=${extensionDir}`,
    `--shadowedge-launch-token=${authorization.token}`,
    `--shadowedge-window-label=${DEFAULT_BRAND.displayName}`,
    '--window-size=1440,900',
  ];

  if (options.remoteDebuggingPort && options.remoteDebuggingPort > 0) {
    args.push(`--remote-debugging-port=${options.remoteDebuggingPort}`);
  }
  if (options.extraArgs?.length) {
    args.push(...options.extraArgs);
  }
  args.push(options.consoleUrl);

  // 本机数据 KEK 绝不传递给浏览器子进程。
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === 'SHADOWEDGE_KEK' || typeof v !== 'string') continue;
    childEnv[k] = v;
  }
  childEnv[KERNEL_LAUNCH_KEK_ENV] = authorization.kekHex;

  const child = spawn(executablePath, args, {
    detached: options.detached ?? false,
    stdio: 'ignore',
    env: childEnv,
  });
  if (options.detached) {
    child.unref();
  }

  return {
    pid: child.pid,
    executablePath,
    userDataDir: paths.consoleUserDataDir,
    consoleUrl: options.consoleUrl,
    child,
  };
}
