import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveConsoleChromiumExecutable,
  resolveFallbackWorkspaceKernelExecutable,
} from '../src/chromium-launcher.js';

function createFakeExecutable(filePath: string): string {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

describe('resolveConsoleChromiumExecutable & workspace fallback', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'juejie-kernel-resolve-'));
    tempDirs.push(dir);
    return dir;
  }

  it('falls back to workspace kernel when env, runtime config, and managed kernel are absent', () => {
    const dir = makeTempDir();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const workspaceBin = createFakeExecutable(join(dir, 'workspace', 'Chromium'));

    expect(
      resolveConsoleChromiumExecutable(dataDir, undefined, {}, [
        join(dir, 'missing', 'Chromium'),
        workspaceBin,
      ]),
    ).toBe(workspaceBin);
    expect(
      resolveFallbackWorkspaceKernelExecutable(dataDir, {}, [
        join(dir, 'missing', 'Chromium'),
        workspaceBin,
      ]),
    ).toBe(workspaceBin);
  });

  it('prefers explicit, env, kernel-runtime.json, and managed current kernel over workspace fallback', () => {
    const dir = makeTempDir();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });

    const explicitBin = createFakeExecutable(join(dir, 'explicit', 'Chromium'));
    const envBin = createFakeExecutable(join(dir, 'env', 'Chromium'));
    const runtimeBin = createFakeExecutable(join(dir, 'runtime', 'Chromium'));
    const workspaceBin = createFakeExecutable(join(dir, 'workspace', 'Chromium'));
    const managedBin = createFakeExecutable(
      process.platform === 'darwin'
        ? join(dataDir, 'kernels', 'current', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
        : join(dataDir, 'kernels', 'current', process.platform === 'win32' ? 'chrome.exe' : 'chrome'),
    );

    // Managed current kernel beats workspace fallback
    expect(resolveConsoleChromiumExecutable(dataDir, undefined, {}, [workspaceBin])).toBe(
      managedBin,
    );
    expect(resolveFallbackWorkspaceKernelExecutable(dataDir, {}, [workspaceBin])).toBeUndefined();

    // kernel-runtime.json beats managed kernel
    writeFileSync(
      join(dataDir, 'kernel-runtime.json'),
      JSON.stringify({ executablePath: runtimeBin }),
      'utf8',
    );
    expect(resolveConsoleChromiumExecutable(dataDir, undefined, {}, [workspaceBin])).toBe(
      runtimeBin,
    );
    expect(resolveFallbackWorkspaceKernelExecutable(dataDir, {}, [workspaceBin])).toBeUndefined();

    // env beats kernel-runtime.json
    expect(
      resolveConsoleChromiumExecutable(
        dataDir,
        undefined,
        { SHADOWEDGE_KERNEL_EXECUTABLE: envBin },
        [workspaceBin],
      ),
    ).toBe(envBin);

    // explicit beats env
    expect(
      resolveConsoleChromiumExecutable(
        dataDir,
        explicitBin,
        { SHADOWEDGE_KERNEL_EXECUTABLE: envBin },
        [workspaceBin],
      ),
    ).toBe(explicitBin);
  });

  it('throws E_KERNEL_NOT_INSTALLED when no kernel exists anywhere', () => {
    const dir = makeTempDir();
    expect(() => resolveConsoleChromiumExecutable(dir, undefined, {}, [])).toThrowError(
      expect.objectContaining({ code: 'E_KERNEL_NOT_INSTALLED' }),
    );
  });
});
