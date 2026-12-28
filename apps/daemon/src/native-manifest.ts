import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_BRAND,
  JUEJIE_NATIVE_HOST_NAME,
  JUEJIE_OFFICIAL_EXTENSION_ID,
} from '@shadowedge/core';
import { resolveDaemonPaths, type DaemonPaths } from './paths.js';

export interface NativeManifestInstallOptions {
  dataDir?: string;
  paths?: DaemonPaths;
  nativeHostScriptPath: string;
  daemonEntryScriptPath?: string;
  nodeExecutablePath?: string;
  allowedOriginsEnv?: string;
  kernelExecutableEnv?: string;
  extraManifestDirs?: string[];
  includeSystemDirs?: boolean;
  extensionId?: string;
}

export interface NativeManifestInstallResult {
  wrapperPath: string;
  manifestPaths: string[];
  extensionId: string;
}

export function defaultNativeMessagingHostDirs(): string[] {
  const home = homedir();
  if (process.platform === 'darwin') {
    return [
      join(home, 'Library', 'Application Support', 'Chromium', 'NativeMessagingHosts'),
    ];
  }
  if (process.platform === 'linux') {
    return [join(home, '.config', 'chromium', 'NativeMessagingHosts')];
  }
  return [];
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 生成可执行的 Native Messaging Host 包装脚本与 Chromium NativeMessagingHosts 清单。
 * Chrome Native Messaging 规范要求 manifest.path 必须为无参绝对可执行路径，
 * 因此通过 0700 包装脚本精确绑定 Node 路径、dataDir 与白名单 Origin。
 */
export function installNativeMessagingHost(
  options: NativeManifestInstallOptions,
): NativeManifestInstallResult {
  const paths = options.paths ?? resolveDaemonPaths(options.dataDir);
  const nodeBin = resolve(options.nodeExecutablePath ?? process.execPath);
  const hostScript = resolve(options.nativeHostScriptPath);
  const daemonScript = options.daemonEntryScriptPath
    ? resolve(options.daemonEntryScriptPath)
    : undefined;
  const extensionId = options.extensionId ?? JUEJIE_OFFICIAL_EXTENSION_ID;

  mkdirSync(dirname(paths.nativeHostBinPath), { recursive: true, mode: 0o700 });

  if (process.platform === 'win32') {
    const lines = [
      '@echo off',
      `set SHADOWEDGE_DATA_DIR=${paths.dataDir}`,
      ...(daemonScript ? [`set JUEJIE_DAEMON_ENTRY=${daemonScript}`] : []),
      ...(options.allowedOriginsEnv
        ? [`set SHADOWEDGE_BRIDGE_ALLOWED_ORIGINS=${options.allowedOriginsEnv}`]
        : []),
      ...(options.kernelExecutableEnv
        ? [`set SHADOWEDGE_KERNEL_EXECUTABLE=${options.kernelExecutableEnv}`]
        : []),
      `"${nodeBin}" "${hostScript}" %*`,
    ];
    writeFileSync(paths.nativeHostBinPath, `${lines.join('\r\n')}\r\n`, 'utf8');
  } else {
    const envLines = [
      `export SHADOWEDGE_DATA_DIR=${shellEscape(paths.dataDir)}`,
      ...(daemonScript ? [`export JUEJIE_DAEMON_ENTRY=${shellEscape(daemonScript)}`] : []),
      ...(options.allowedOriginsEnv
        ? [`export SHADOWEDGE_BRIDGE_ALLOWED_ORIGINS=${shellEscape(options.allowedOriginsEnv)}`]
        : []),
      ...(options.kernelExecutableEnv
        ? [`export SHADOWEDGE_KERNEL_EXECUTABLE=${shellEscape(options.kernelExecutableEnv)}`]
        : []),
    ];
    const script = [
      '#!/bin/sh',
      ...envLines,
      `exec ${shellEscape(nodeBin)} ${shellEscape(hostScript)} "$@"`,
      '',
    ].join('\n');
    writeFileSync(paths.nativeHostBinPath, script, { mode: 0o700 });
    chmodSync(paths.nativeHostBinPath, 0o700);
  }

  const manifest = {
    name: JUEJIE_NATIVE_HOST_NAME,
    description: `${DEFAULT_BRAND.displayName} Local Engine Native Messaging Bridge`,
    path: paths.nativeHostBinPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };

  const targetDirs = new Set<string>([
    ...(options.includeSystemDirs === false ? [] : defaultNativeMessagingHostDirs()),
    join(paths.consoleUserDataDir, 'NativeMessagingHosts'),
    ...(options.extraManifestDirs ?? []),
  ]);

  const manifestPaths: string[] = [];
  for (const dir of targetDirs) {
    mkdirSync(dir, { recursive: true });
    const manifestPath = join(dir, `${JUEJIE_NATIVE_HOST_NAME}.json`);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    manifestPaths.push(manifestPath);
  }

  return {
    wrapperPath: paths.nativeHostBinPath,
    manifestPaths,
    extensionId,
  };
}
