import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rebaseChromium } from './rebase.mjs';

const OLD = '156.0.8078.91';
const NEW = '158.0.8127.91';
const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

function patch(file, before, addition) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,2 +1,3 @@\n ${before}\n+${addition}\n two\n`;
}

function fixture({ conflict = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'shadowedge-rebase-test-'));
  directories.push(root);
  const origin = join(root, 'origin');
  mkdirSync(origin);
  git(root, 'init', '-b', 'main', origin);
  git(origin, 'config', 'user.email', 'tests@shadowedge.invalid');
  git(origin, 'config', 'user.name', 'ShadowEdge Tests');
  writeFileSync(join(origin, 'feature.txt'), 'alpha\ntwo\n');
  writeFileSync(join(origin, 'second.txt'), 'one\ntwo\n');
  writeFileSync(join(origin, 'version.txt'), `${OLD}\n`);
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'old');
  const oldCommit = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'tag', OLD);

  writeFileSync(join(origin, 'version.txt'), `${NEW}\n`);
  if (conflict) writeFileSync(join(origin, 'second.txt'), 'one\nupstream-two\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'new upstream');
  git(origin, 'tag', NEW);

  const runner = join(root, 'runner');
  git(root, 'clone', origin, runner);
  const repository = join(root, 'shadowedge');
  const patchDirectory = join(repository, 'patches', 'chromium', '156');
  mkdirSync(patchDirectory, { recursive: true });
  writeFileSync(join(repository, 'chromium.version'), `tag=${OLD}\ncommit=${oldCommit}\n`);
  writeFileSync(join(patchDirectory, '0001-first.patch'), patch('feature.txt', 'alpha', 'shadowedge'));
  writeFileSync(join(patchDirectory, '0002-second.patch'), patch('second.txt', 'one', 'second-patch'));
  writeFileSync(join(patchDirectory, 'README.md'), '# patches/chromium/156 — test patches\n');
  return { root, origin, runner, repository, patchDirectory };
}

describe('Chromium 独立 worktree 补丁 rebase', () => {
  it('按顺序重放全部补丁，生成候选目录但不提前更新发布锁', async () => {
    const { root, runner, repository } = fixture();
    const worktree = join(root, 'rebased-src');
    const output = join(root, 'report.json');
    const report = await rebaseChromium({
      repository,
      source: runner,
      target: NEW,
      worktree,
      output,
      skipFetch: true,
      now: '2026-12-02T05:00:00.000Z',
    });

    expect(report.status).toBe('rebased-pending-validation');
    expect(report.lockUpdated).toBe(false);
    expect(report.patchDirectory).toBe('patches/chromium/158');
    expect(report.target.commit).toBe(git(runner, 'rev-parse', NEW));
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toContain('shadowedge');
    expect(readFileSync(join(worktree, 'second.txt'), 'utf8')).toContain('second-patch');
    expect(readFileSync(join(repository, 'chromium.version'), 'utf8')).toContain(`tag=${OLD}`);
    expect(readFileSync(join(repository, 'patches', 'chromium', '158', 'README.md'), 'utf8'))
      .toContain('# patches/chromium/158');
    expect(JSON.parse(readFileSync(output, 'utf8')).status).toBe('rebased-pending-validation');
  });

  it('第二个补丁冲突时第一个也不写入，并保留现场和人工任务', async () => {
    const { root, runner, repository } = fixture({ conflict: true });
    const worktree = join(root, 'conflict-src');
    const report = await rebaseChromium({
      repository,
      source: runner,
      target: NEW,
      worktree,
      output: join(root, 'conflict-report.json'),
      skipFetch: true,
    });

    expect(report.status).toBe('conflict');
    expect(report.conflicts.map((conflict) => conflict.patch)).toEqual(['0002-second.patch']);
    expect(report.manualTasks[0].id).toBe(`chromium-patch-conflict-${NEW}`);
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('alpha\ntwo\n');
    expect(existsSync(join(repository, 'patches', 'chromium', '158'))).toBe(false);
    expect(readFileSync(join(repository, 'chromium.version'), 'utf8')).toContain(`tag=${OLD}`);
  });

  it('拒绝 downgrade 或同版本伪 rebase', async () => {
    const { runner, repository, root } = fixture();
    await expect(rebaseChromium({
      repository,
      source: runner,
      target: OLD,
      worktree: join(root, 'same-src'),
      skipFetch: true,
    })).rejects.toThrow('必须新于当前锁定版本');
  });
});
