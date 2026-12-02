#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  compareChromiumVersions,
  fetchStableVersion,
  listPatchSeries,
  parseChromiumVersion,
  readKernelLock,
} from './check-upstream.mjs';

function git(repository, args, allowFailure = false) {
  const result = spawnSync('git', ['-C', repository, ...args], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result;
}

function writeReport(path, report) {
  if (!path) return;
  const output = resolve(path);
  mkdirSync(dirname(output), { recursive: true });
  const temporary = `${output}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, output);
}

function conflictTask(target, worktree, conflicts) {
  return {
    id: `chromium-patch-conflict-${target}`,
    title: `人工解决 Chromium ${target} 的 ${conflicts.length} 个补丁冲突`,
    priority: 'P0',
    steps: [
      `cd ${worktree}`,
      ...conflicts.map((conflict) =>
        `git apply --3way ${conflict.patchPath}；人工检查三方结果并重新导出 ${conflict.patch}`,
      ),
      '全部冲突解决后重新运行 rebase；不得跳过失败补丁或改变补丁顺序',
      '通过完整构建与探针后，才可更新 chromium.version',
    ],
  };
}

function publishPatchCandidates(repository, patchSeries, target) {
  const targetMajor = parseChromiumVersion(target)[0];
  if (targetMajor === patchSeries.major) return relative(repository, patchSeries.directory).split('\\').join('/');
  const targetDirectory = join(repository, 'patches', 'chromium', String(targetMajor));
  if (existsSync(targetDirectory)) {
    throw new Error(`目标补丁目录已存在，拒绝覆盖：${targetDirectory}`);
  }
  mkdirSync(targetDirectory, { recursive: true });
  for (const name of patchSeries.names) {
    copyFileSync(join(patchSeries.directory, name), join(targetDirectory, name));
  }
  const readmeSource = join(patchSeries.directory, 'README.md');
  if (existsSync(readmeSource)) {
    const readme = readFileSync(readmeSource, 'utf8').replace(
      `# patches/chromium/${patchSeries.major} `,
      `# patches/chromium/${targetMajor} `,
    );
    writeFileSync(join(targetDirectory, 'README.md'), readme);
  }
  return relative(repository, targetDirectory).split('\\').join('/');
}

/**
 * 在独立 worktree 重放补丁。所有补丁先对干净目标做 preflight；任何冲突都不会部分写入。
 * 成功只代表 rebase 完成，锁定文件必须等真实构建和探针通过后才能更新。
 */
export async function rebaseChromium(options) {
  const repository = resolve(options.repository);
  const source = resolve(options.source);
  const lock = readKernelLock(repository);
  const target = options.target ?? await fetchStableVersion(options.fetchImpl);
  parseChromiumVersion(target);
  if (compareChromiumVersions(target, lock.tag) <= 0) {
    throw new Error(`rebase 目标 ${target} 必须新于当前锁定版本 ${lock.tag}`);
  }
  const patchSeries = listPatchSeries(repository, lock.tag);
  const targetMajor = parseChromiumVersion(target)[0];
  const targetPatchDirectory = join(repository, 'patches', 'chromium', String(targetMajor));
  if (targetMajor !== patchSeries.major && existsSync(targetPatchDirectory)) {
    throw new Error(`目标补丁目录已存在，拒绝覆盖：${targetPatchDirectory}`);
  }
  const worktree = resolve(options.worktree ?? join(
    repository, 'chromium-build', 'rebases', target, 'src',
  ));
  const output = options.output ?? join(
    repository, 'chromium-build', 'reports', `rebase-${target}.json`,
  );
  const startedAt = options.now ?? new Date().toISOString();
  if (!existsSync(join(source, '.git'))) throw new Error(`Chromium 源码仓库不可用：${source}`);
  if (existsSync(worktree)) throw new Error(`rebase worktree 已存在，请人工检查后复用或移除：${worktree}`);
  mkdirSync(dirname(worktree), { recursive: true });
  if (!options.skipFetch) git(source, ['fetch', '--depth', '1', 'origin', 'tag', target]);
  const targetCommit = git(source, ['rev-parse', `${target}^{commit}`]).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(targetCommit)) throw new Error(`无法解析目标 tag：${target}`);
  git(source, ['worktree', 'add', '--detach', worktree, targetCommit]);

  const base = {
    schemaVersion: 1,
    startedAt,
    source,
    worktree,
    from: lock,
    target: { tag: target, commit: targetCommit },
    patchSeries: { major: patchSeries.major, names: patchSeries.names },
  };
  const conflicts = [];
  for (const patch of patchSeries.names) {
    const patchPath = join(patchSeries.directory, patch);
    const checked = git(worktree, ['apply', '--check', patchPath], true);
    if (checked.status !== 0) {
      conflicts.push({
        patch,
        patchPath,
        diagnostic: checked.stderr.trim() || checked.stdout.trim(),
      });
    }
  }
  if (conflicts.length > 0) {
    const report = {
      ...base,
      status: 'conflict',
      finishedAt: new Date().toISOString(),
      conflicts,
      manualTasks: [conflictTask(target, worktree, conflicts)],
      lockUpdated: false,
    };
    writeReport(output, report);
    return { ...report, output };
  }

  for (const patch of patchSeries.names) {
    git(worktree, ['apply', join(patchSeries.directory, patch)]);
    const whitespace = git(worktree, ['diff', '--check'], true);
    if (whitespace.status !== 0) {
      throw new Error(`${patch} 引入空白错误：${whitespace.stdout.trim()}`);
    }
  }
  const patchDirectory = publishPatchCandidates(repository, patchSeries, target);
  const report = {
    ...base,
    status: 'rebased-pending-validation',
    finishedAt: new Date().toISOString(),
    patchDirectory,
    lockUpdated: false,
    nextSteps: [
      '在 worktree 对应 gclient 根目录同步依赖并运行 hooks',
      '使用独立输出目录完成 dev/release 构建',
      '运行 golden、40/40 探针、五类 Worker、网络 UA-CH、WebRTC、启动令牌与裸启拒绝',
      '全部通过后人工审核补丁并更新 chromium.version；失败则保持旧锁定版本',
    ],
  };
  writeReport(output, report);
  return { ...report, output };
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--') continue;
    if (key === '--skip-fetch') {
      result.skipFetch = true;
      continue;
    }
    if (!['--repository', '--source', '--target', '--worktree', '--output'].includes(key)) {
      throw new Error(`未知参数: ${key}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} 缺少值`);
    result[key.slice(2)] = value;
    index += 1;
  }
  return result;
}

async function main() {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const args = parseArgs(process.argv.slice(2));
  const chromiumRoot = process.env.CHROMIUM_ROOT ?? '/Volumes/ChromiumBuild/chromium';
  const report = await rebaseChromium({
    ...args,
    repository: args.repository ?? repository,
    source: args.source ?? join(chromiumRoot, 'src'),
  });
  console.log(JSON.stringify({
    status: report.status,
    target: report.target.tag,
    worktree: report.worktree,
    conflicts: report.conflicts?.map((conflict) => conflict.patch) ?? [],
    manualTasks: report.manualTasks?.map((task) => task.id) ?? [],
    lockUpdated: report.lockUpdated,
    output: report.output,
  }, null, 2));
  if (report.status === 'conflict') process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
