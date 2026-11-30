const { spawnSync } = require('node:child_process');
const { join } = require('node:path');

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 执行失败（${result.status ?? 'unknown'}）`);
}

/** 无 Developer ID 的内部包也必须重新封装签名，否则复制资源后会被 macOS 误判为损坏。 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const chromium = join(app, 'Contents', 'Resources', 'kernel', 'Chromium.app');
  console.log('正在为内部测试安装包重新签名（ad-hoc）…');
  for (const target of [chromium, app]) {
    run('codesign', ['--deep', '--force', '--preserve-metadata=entitlements', '--sign', '-', target]);
    run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', target]);
  }
};
