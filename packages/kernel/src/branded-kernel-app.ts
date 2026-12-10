import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConsoleLogger, getProfileDisplayName } from '@shadowedge/core';
import type { BrowserProfile } from '@shadowedge/core';

const log = createConsoleLogger({ component: 'kernel-brand' });
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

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
    name: 'JueJie',
  };
  profile.info_cache = infoCache;
  localState.profile = profile;
  writeFileSync(localStatePath, `${JSON.stringify(localState, null, 2)}\n`, 'utf8');
}

/**
 * macOS Dock 悬停名来自 Launch Services 登记的 .app 元数据，CDP DockTile 只能改图标/角标。
 * 为每个环境生成硬链接克隆：文件共享 inode，不占内核体积；不能用符号链接，否则 Helper 会被沙箱拦截。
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
    const appPath = join(bundleRoot, `JueJie-${safeBundleToken(profile.id)}.app`);
    const appContents = join(appPath, 'Contents');
    const appMacOs = join(appContents, 'MacOS');
    rmSync(appPath, { recursive: true, force: true });
    mkdirSync(bundleRoot, { recursive: true });

    const sourceExecutable = join(contentsDir, 'MacOS', 'Chromium');
    const targetExecutable = join(appMacOs, 'Chromium');
    const clone = spawnSync('/bin/cp', ['-al', sourceApp, appPath], { stdio: 'ignore' });
    if (clone.error) throw clone.error;
    if (clone.status !== 0) throw new Error('cp -al failed');

    const plist = readFileSync(join(contentsDir, 'Info.plist'), 'utf8');
    const brandedPlist = [
      ['CFBundleName', `JueJie · ${instanceName}`],
      ['CFBundleDisplayName', `JueJie · ${instanceName}`],
      ['CFBundleIdentifier', `com.juejie.environment.${safeBundleToken(profile.id)}`],
    ].reduce((current, [key, value]) => replacePlistString(current, key, escapePlistValue(value)), plist);
    const targetPlist = join(appContents, 'Info.plist');
    rmSync(targetPlist, { force: true });
    writeFileSync(targetPlist, brandedPlist, 'utf8');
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
