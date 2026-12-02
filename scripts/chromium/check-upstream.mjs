#!/usr/bin/env node
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STABLE_ENDPOINT =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json';
const VERSION_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;

export function parseChromiumVersion(value) {
  if (!VERSION_PATTERN.test(value)) throw new Error(`非法 Chromium 完整版本号: ${value}`);
  return value.split('.').map(Number);
}

export function compareChromiumVersions(left, right) {
  const a = parseChromiumVersion(left);
  const b = parseChromiumVersion(right);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function readKernelLock(repository) {
  const source = readFileSync(join(repository, 'chromium.version'), 'utf8');
  const tag = source.match(/^tag=(.+)$/m)?.[1]?.trim();
  const commit = source.match(/^commit=(.+)$/m)?.[1]?.trim();
  if (!tag || !commit || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('chromium.version 必须同时包含合法 tag 与 40 位 commit');
  }
  parseChromiumVersion(tag);
  return { tag, commit };
}

export function listPatchSeries(repository, tag) {
  const major = parseChromiumVersion(tag)[0];
  const directory = join(repository, 'patches', 'chromium', String(major));
  const names = readdirSync(directory).filter((name) => name.endsWith('.patch')).sort();
  if (names.length === 0) throw new Error(`补丁目录为空: ${directory}`);
  names.forEach((name, index) => {
    const expected = `${String(index + 1).padStart(4, '0')}-`;
    if (!name.startsWith(expected)) {
      throw new Error(`补丁必须连续排序：期望 ${expected}，实际 ${name}`);
    }
  });
  return { major, directory, names };
}

export async function fetchStableVersion(fetchImpl = fetch) {
  const response = await fetchImpl(STABLE_ENDPOINT, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`上游版本接口返回 HTTP ${response.status}`);
  const body = await response.json();
  const version = body?.channels?.Stable?.version;
  if (typeof version !== 'string') throw new Error('上游响应缺少 channels.Stable.version');
  parseChromiumVersion(version);
  return version;
}

function manualRebaseTask(lock, stable, patchSeries, runnerAvailable) {
  const targetMajor = parseChromiumVersion(stable)[0];
  return {
    id: `chromium-rebase-${stable}`,
    title: `将 ${patchSeries.names.length} 个补丁从 ${lock.tag} rebase 到 ${stable}`,
    priority: 'P0',
    reason: runnerAvailable
      ? '上游 Stable 已前进，发布前必须完成补丁重放与探针回归'
      : '上游 Stable 已前进，且当前构建机源码目录不可用',
    steps: [
      ...(runnerAvailable ? [] : ['挂载 Chromium 构建卷并准备 depot_tools / Xcode 构建机']),
      `git fetch --depth 1 origin tag ${stable}`,
      `从 patches/chromium/${patchSeries.major} 创建 patches/chromium/${targetMajor}，保持补丁顺序不变`,
      `在干净的 ${stable} 工作树逐个执行 git apply --check；冲突必须人工三方合并并重新导出补丁`,
      '全部补丁通过后更新 chromium.version 的 tag/commit，并生成同版本 UA catalog 新快照',
      '运行 golden、40/40 探针、五类 Worker、网络 UA-CH、WebRTC、启动令牌与裸启拒绝；报告全部通过后才允许发布',
    ],
  };
}

export async function runUpstreamCheck(options) {
  const repository = resolve(options.repository);
  const chromiumRoot = resolve(options.chromiumRoot ?? '/Volumes/ChromiumBuild/chromium');
  const lock = readKernelLock(repository);
  const patchSeries = listPatchSeries(repository, lock.tag);
  const stable = await fetchStableVersion(options.fetchImpl);
  const comparison = compareChromiumVersions(lock.tag, stable);
  const runnerAvailable = existsSync(join(chromiumRoot, 'src', '.git'));
  const updateAvailable = comparison < 0;
  const manualTasks = updateAvailable
    ? [manualRebaseTask(lock, stable, patchSeries, runnerAvailable)]
    : [];
  const report = {
    schemaVersion: 1,
    checkedAt: options.now ?? new Date().toISOString(),
    status: comparison === 0 ? 'up-to-date' : updateAvailable ? 'rebase-required' : 'upstream-older-than-lock',
    lock,
    upstream: { stable, endpoint: STABLE_ENDPOINT },
    updateAvailable,
    runner: { chromiumRoot, available: runnerAvailable },
    patchSeries: { major: patchSeries.major, count: patchSeries.names.length, names: patchSeries.names },
    manualTasks,
  };
  if (options.output) {
    const output = resolve(options.output);
    mkdirSync(dirname(output), { recursive: true });
    const temporary = `${output}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, output);
    report.output = output;
    // 输出路径不属于冻结报告摘要，写回仅供调用方定位报告。
  }
  return report;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--') continue;
    if (key === '--require-current') {
      options.requireCurrent = true;
      continue;
    }
    if (!['--output', '--chromium-root', '--repository'].includes(key)) {
      throw new Error(`未知参数: ${key}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} 缺少值`);
    options[key.slice(2)] = value;
    index += 1;
  }
  return options;
}

async function main() {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const args = parseArgs(process.argv.slice(2));
  const report = await runUpstreamCheck({
    repository: args.repository ?? repository,
    chromiumRoot: args.chromiumRoot,
    output: args.output ?? join(repository, 'chromium-build', 'reports', 'upstream-check.json'),
  });
  console.log(JSON.stringify({
    status: report.status,
    locked: report.lock.tag,
    stable: report.upstream.stable,
    runnerAvailable: report.runner.available,
    manualTasks: report.manualTasks.map((task) => task.id),
    output: report.output,
  }, null, 2));
  if (args.requireCurrent && report.status !== 'up-to-date') {
    throw new Error(`发布锁定版本 ${report.lock.tag} 不是当前 Stable ${report.upstream.stable}，已停止发布`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
