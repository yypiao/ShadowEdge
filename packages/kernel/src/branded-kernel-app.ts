import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createConsoleLogger, DEFAULT_BRAND, getProfileDisplayName } from '@shadowedge/core';
import type { BrowserProfile } from '@shadowedge/core';

const log = createConsoleLogger({ component: 'kernel-brand' });
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const CODESIGN = '/usr/bin/codesign';
const XATTR = '/usr/bin/xattr';
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveProfileBrandIconPath(): string | undefined {
  const candidates = [
    process.env.SHADOWEDGE_BRAND_ICON_PATH?.trim(),
    resolve(MODULE_DIR, '../../../apps/daemon/assets/brand/icon.icns'),
    resolve(MODULE_DIR, '../../../apps/desktop/assets/brand/icon.icns'),
  ];
  for (const item of candidates) {
    if (item && existsSync(item)) return item;
  }
  return undefined;
}

function replacePlistString(plist: string, key: string, value: string): string {
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
  if (!pattern.test(plist)) return `${plist}\n<key>${key}</key>\n<string>${value}</string>\n`;
  return plist.replace(pattern, `$1${value}$2`);
}

function safeBundleToken(profileId: string): string {
  return profileId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 64) || 'profile';
}

function escapePlistValue(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function ensureJueJieBrowserProfileName(userDataDir: string): void {
  const localStatePath = join(userDataDir, 'Local State');
  let localState: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(localStatePath, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      localState = parsed as Record<string, unknown>;
    }
  } catch {
    // 首次启动没有 Local State，直接创建最小结构。
  }
  const profile = typeof localState.profile === 'object' && localState.profile !== null
    ? localState.profile as Record<string, unknown>
    : {};
  const infoCache = typeof profile.info_cache === 'object' && profile.info_cache !== null
    ? profile.info_cache as Record<string, unknown>
    : {};
  infoCache.Default = {
    ...(typeof infoCache.Default === 'object' && infoCache.Default !== null
      ? infoCache.Default as Record<string, unknown>
      : {}),
    name: DEFAULT_BRAND.nameZh,
  };
  profile.info_cache = infoCache;
  localState.profile = profile;
  writeFileSync(localStatePath, `${JSON.stringify(localState, null, 2)}\n`, 'utf8');
}

/**
 * macOS Dock 悬停名来自 Launch Services 登记的 .app 元数据，CDP DockTile 只能改图标/角标。
 * 为每个环境生成 APFS 写时复制克隆：共享数据块且不占额外内核体积。
 * 不能用硬链接：重新签名会改写主程序的签名信息，多环境必须使用独立 inode。
 * 也不能用符号链接，否则 Helper 会被沙箱拦截。
 */
export function ensureProfileBrandedKernelApp(
  executablePath: string,
  profile: BrowserProfile,
): string {
  if (process.platform !== 'darwin') return executablePath;

  const executable = resolve(executablePath);
  const macOsDir = dirname(executable);
  const contentsDir = dirname(macOsDir);
  const sourceApp = dirname(contentsDir);
  if (basename(macOsDir) !== 'MacOS' || basename(contentsDir) !== 'Contents' || basename(sourceApp) !== 'Chromium.app') {
    return executablePath;
  }

  try {
    const instanceName = getProfileDisplayName(profile).trim() || profile.name;
    const bundleRoot = join(profile.storage.userDataDir, '.juejie-app');
    const appPath = join(bundleRoot, `${DEFAULT_BRAND.nameEn}-${safeBundleToken(profile.id)}.app`);
    const appContents = join(appPath, 'Contents');
    const appMacOs = join(appContents, 'MacOS');
    rmSync(bundleRoot, { recursive: true, force: true });
    mkdirSync(bundleRoot, { recursive: true });

    const sourceExecutable = join(contentsDir, 'MacOS', 'Chromium');
    const targetExecutable = join(appMacOs, 'Chromium');
    let clone = spawnSync('/bin/cp', ['-cR', sourceApp, appPath], { stdio: 'ignore' });
    if (clone.error || clone.status !== 0) {
      rmSync(appPath, { recursive: true, force: true });
      clone = spawnSync('/bin/cp', ['-R', sourceApp, appPath], { stdio: 'ignore' });
    }
    if (clone.error) throw clone.error;
    if (clone.status !== 0) throw new Error('cp kernel app failed');

    const plist = readFileSync(join(contentsDir, 'Info.plist'), 'utf8');
    const brandedPlist = [
      ['CFBundleName', `${DEFAULT_BRAND.nameZh} · ${instanceName}`],
      ['CFBundleDisplayName', `${DEFAULT_BRAND.nameZh} · ${instanceName}`],
      ['CFBundleIdentifier', `com.tonghulu.environment.${safeBundleToken(profile.id)}`],
    ].reduce((current, [key, value]) => replacePlistString(current, key, escapePlistValue(value)), plist);
    const targetPlist = join(appContents, 'Info.plist');
    rmSync(targetPlist, { force: true });
    writeFileSync(targetPlist, brandedPlist, 'utf8');
    const resourcesDir = join(appContents, 'Resources');
    const brandIcon = resolveProfileBrandIconPath();
    if (brandIcon && existsSync(resourcesDir)) {
      const targetIcns = join(resourcesDir, 'app.icns');
      rmSync(targetIcns, { force: true });
      copyFileSync(brandIcon, targetIcns);
      // 移除 Chromium 原生 Assets.car 资产目录，避免 macOS 优先回退默认图标。
      rmSync(join(resourcesDir, 'Assets.car'), { force: true });
    }
    // 改写 Info.plist 会使原内核的代码签名失效。失效签名会让 LaunchServices
    // 拒绝浏览器发起的 Finder 定位/打开请求，必须在登记前重新密封应用束。
    const sign = spawnSync(CODESIGN, [
      '--force',
      '--sign', '-',
      '--timestamp=none',
      appPath,
    ], { stdio: 'ignore' });
    if (sign.error) throw sign.error;
    if (sign.status !== 0) throw new Error('codesign failed');
    // 当守护进程由带 LSFileQuarantineEnabled 的主控浏览器经 Native Messaging 拉起时，
    // macOS 会把 com.apple.quarantine 继承打到新克隆/重签的 .app 上，导致 Gatekeeper
    // 对 ad-hoc 签名的外壳报“已损坏，无法打开”。必须在登记/启动前递归清除隔离属性。
    if (existsSync(XATTR)) {
      spawnSync(XATTR, ['-dr', 'com.apple.quarantine', appPath], { stdio: 'ignore' });
    }
    mkdirSync(profile.storage.userDataDir, { recursive: true });
    ensureJueJieBrowserProfileName(profile.storage.userDataDir);

    if (existsSync(LSREGISTER)) {
      spawnSync(LSREGISTER, ['-f', appPath], { stdio: 'ignore' });
    }
    return targetExecutable;
  } catch (error) {
    log.warn('环境品牌外壳创建失败，继续使用原始内核', {
      profileId: profile.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return executablePath;
  }
}
