import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repository = resolve(desktop, '../..');
const golden = spawnSync(
  process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
  ['--filter', '@shadowedge/fingerprint', 'test:golden'],
  { cwd: repository, stdio: 'inherit' },
);
if (golden.error) throw golden.error;
if (golden.status !== 0) {
  throw new Error('跨版本指纹 golden 校验失败，已停止发布；不得用新算法或新素材覆盖历史环境');
}
const lock = readFileSync(join(repository, 'chromium.version'), 'utf8').match(/^tag=(.+)$/m)?.[1]?.trim();
if (!lock) throw new Error('chromium.version 缺少 tag');

const executableName = process.platform === 'win32' ? 'chrome.exe' : process.platform === 'darwin' ? 'Chromium' : 'chrome';
const bundle = (root) => process.platform === 'darwin'
  ? join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
  : join(root, executableName);
const candidates = [
  process.env.SHADOWEDGE_KERNEL_EXECUTABLE,
  '/Volumes/ChromiumBuild/chromium/src/out/ShadowEdge/Chromium.app/Contents/MacOS/Chromium',
  '/Volumes/ChromiumBuild/chromium/src/out/ShadowEdge-dev/Chromium.app/Contents/MacOS/Chromium',
  bundle(join(repository, 'chromium-build', 'src', 'out', 'ShadowEdge')),
].filter((path) => Boolean(path));

function appVersion(executable) {
  if (process.platform !== 'darwin') return lock;
  const info = join(dirname(dirname(executable)), 'Info.plist');
  const source = readFileSync(info, 'utf8');
  return source.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
}

let executable;
for (const candidate of candidates) {
  if (!existsSync(candidate)) continue;
  if (appVersion(candidate) === lock) {
    executable = candidate;
    break;
  }
  if (process.env.SHADOWEDGE_KERNEL_EXECUTABLE) {
    throw new Error(`指定内核版本 ${appVersion(candidate) ?? '未知'} 与锁定版本 ${lock} 不一致`);
  }
}
if (!executable) {
  throw new Error(`未找到 Chromium ${lock}。请设置 SHADOWEDGE_KERNEL_EXECUTABLE 为正式构建的可执行文件。`);
}

const resources = join(desktop, 'build', 'kernel');
rmSync(resources, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });
if (process.platform === 'darwin') {
  const app = resolve(executable, '../../..');
  const bundledApp = join(resources, 'Chromium.app');
  cpSync(app, bundledApp, { recursive: true, verbatimSymlinks: true });
  // 可执行文件和内部目录名保持不变，避免影响 CDP 启动；系统展示名称和图标切换为 JueJie。
  const info = join(bundledApp, 'Contents', 'Info.plist');
  for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
    const result = spawnSync('plutil', ['-replace', key, '-string', 'JueJie', info], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`写入浏览器 ${key} 失败`);
  }
  const bundledResources = join(bundledApp, 'Contents', 'Resources');
  cpSync(join(desktop, 'assets', 'brand', 'icon.icns'), join(bundledResources, 'app.icns'));
  // 权限说明也使用产品名，但保留 Chromium 作者的版权归属。
  for (const entry of readdirSync(bundledResources, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.lproj')) continue;
    const strings = join(bundledResources, entry.name, 'InfoPlist.strings');
    if (!existsSync(strings)) continue;
    const localized = readFileSync(strings, 'utf8')
      .replaceAll('The Chromium Authors', '__CHROMIUM_AUTHORS__')
      .replaceAll('Chromium', 'JueJie')
      .replaceAll('__CHROMIUM_AUTHORS__', 'The Chromium Authors');
    writeFileSync(strings, localized, 'utf8');
  }
} else {
  throw new Error('当前一键安装包流程先支持 macOS；Windows 需要使用对应平台的 Chromium 构建。');
}
writeFileSync(join(resources, 'manifest.json'), `${JSON.stringify({
  version: lock,
  platform: process.platform,
  arch: process.arch,
}, null, 2)}\n`, { mode: 0o600 });

const dmgResources = join(desktop, 'build', 'dmg');
mkdirSync(dmgResources, { recursive: true });
const installer = `#!/bin/bash
set -Eeuo pipefail

SOURCE_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
SOURCE_APP="$SOURCE_DIR/JueJie.app"
INSTALL_ROOT="\${SHADOWEDGE_INSTALL_ROOT:-/Applications}"
TARGET_APP="$INSTALL_ROOT/JueJie.app"

trap 'printf "\n❌ 安装失败。请保留此窗口并把错误信息发给管理员。\n" >&2; read -r -p "按回车关闭…" || true' ERR

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  printf '❌ 此安装包只支持 Apple Silicon（M 系列）Mac。\n' >&2
  exit 1
fi
if [[ ! -d "$SOURCE_APP" ]]; then
  printf '❌ 未找到 JueJie.app，请从原始 DMG 运行此安装程序。\n' >&2
  exit 1
fi
if pgrep -x JueJie >/dev/null 2>&1 && [[ "$INSTALL_ROOT" == "/Applications" ]]; then
  printf '正在退出旧版 JueJie…\n'
  osascript -e 'tell application "JueJie" to quit' || true
  for _ in {1..30}; do
    pgrep -x JueJie >/dev/null 2>&1 || break
    sleep 1
  done
fi
if pgrep -x JueJie >/dev/null 2>&1 && [[ "$INSTALL_ROOT" == "/Applications" ]]; then
  printf '❌ 请先完全退出 JueJie，再重新运行安装程序。\n' >&2
  exit 1
fi

printf '正在安装钧界 JueJie 到 %s…\n' "$TARGET_APP"
mkdir -p "$INSTALL_ROOT"
if [[ -d "$TARGET_APP" ]]; then
  BACKUP="$HOME/.Trash/JueJie-old-$(date +%Y%m%d-%H%M%S).app"
  printf '旧版本将移至：%s\n' "$BACKUP"
  mv "$TARGET_APP" "$BACKUP"
fi
cp -R "$SOURCE_APP" "$TARGET_APP"

printf '正在移除下载隔离标记并验证签名…\n'
xattr -dr com.apple.quarantine "$TARGET_APP" || true
codesign --verify --deep --strict "$TARGET_APP"

if [[ "\${SHADOWEDGE_INSTALLER_NO_OPEN:-0}" != "1" ]]; then
  open "$TARGET_APP"
fi
printf '\n✅ 钧界 JueJie 安装完成。\n'
read -r -p '按回车关闭此窗口…' || true
`;
const installerPath = join(dmgResources, '安装 JueJie.command');
writeFileSync(installerPath, installer, { mode: 0o755 });
writeFileSync(join(dmgResources, '安装说明.txt'), `钧界 JueJie 内部测试版（Apple Silicon）\n\n推荐安装方式：\n1. 双击“安装 JueJie.command”。\n2. 安装程序会复制 APP 到“应用程序”、移除隔离标记、验证签名并打开。\n\n也可以手动将 JueJie 拖入“应用程序”，首次右键选择“打开”。\n如手动安装后仍提示“已损坏”，在“终端”执行：\n   xattr -dr com.apple.quarantine /Applications/JueJie.app\n   open /Applications/JueJie.app\n\n此包已完成 ad-hoc 资源签名，但未使用 Apple Developer ID 公证。\n安装程序只处理钧界 JueJie，不会关闭系统 Gatekeeper。\n`, 'utf8');

console.log(`内置 Chromium ${lock}: ${executable}`);
const result = spawnSync('pnpm', ['exec', 'electron-builder', ...process.argv.slice(2)], {
  cwd: desktop,
  stdio: 'inherit',
  env: process.env,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
