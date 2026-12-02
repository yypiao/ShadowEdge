import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareChromiumVersions,
  listPatchSeries,
  runUpstreamCheck,
  STABLE_ENDPOINT,
} from './check-upstream.mjs';

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'shadowedge-upstream-check-'));
  directories.push(root);
  const repository = join(root, 'repository');
  const patches = join(repository, 'patches', 'chromium', '156');
  mkdirSync(patches, { recursive: true });
  writeFileSync(join(repository, 'chromium.version'),
    'tag=156.0.8078.91\ncommit=e7e3e86be6ccc48fe29e05cd5e682e41d41efc5a\n');
  writeFileSync(join(patches, '0001-first.patch'), 'first\n');
  writeFileSync(join(patches, '0002-second.patch'), 'second\n');
  return { root, repository, patches };
}

const stableResponse = (version) => async (url, options) => {
  expect(url).toBe(STABLE_ENDPOINT);
  expect(options.headers.accept).toBe('application/json');
  return { ok: true, status: 200, json: async () => ({ channels: { Stable: { version } } }) };
};

describe('Chromium 上游安全版本检查', () => {
  it('发现新版时生成包含补丁顺序和构建步骤的人工任务', async () => {
    const { root, repository } = workspace();
    const output = join(root, 'report.json');
    const report = await runUpstreamCheck({
      repository,
      chromiumRoot: join(root, 'missing-runner'),
      fetchImpl: stableResponse('158.0.8127.91'),
      now: '2026-12-02T04:00:00.000Z',
      output,
    });
    expect(report).toMatchObject({
      status: 'rebase-required',
      updateAvailable: true,
      runner: { available: false },
      patchSeries: { count: 2, names: ['0001-first.patch', '0002-second.patch'] },
    });
    expect(report.manualTasks).toHaveLength(1);
    expect(report.manualTasks[0].id).toBe('chromium-rebase-158.0.8127.91');
    expect(report.manualTasks[0].steps.join('\n')).toContain('40/40');
    expect(JSON.parse(readFileSync(output, 'utf8')).checkedAt).toBe('2026-12-02T04:00:00.000Z');
  });

  it('锁定当前 Stable 且无缺口时不创建升级任务', async () => {
    const { root, repository } = workspace();
    mkdirSync(join(root, 'runner', 'src', '.git'), { recursive: true });
    const report = await runUpstreamCheck({
      repository,
      chromiumRoot: join(root, 'runner'),
      fetchImpl: stableResponse('156.0.8078.91'),
    });
    expect(report.status).toBe('up-to-date');
    expect(report.runner.available).toBe(true);
    expect(report.manualTasks).toEqual([]);
  });

  it('上游版本异常旧也不被误判为可安全升级', async () => {
    const { root, repository } = workspace();
    const report = await runUpstreamCheck({
      repository,
      chromiumRoot: root,
      fetchImpl: stableResponse('155.0.0.1'),
    });
    expect(report.status).toBe('upstream-older-than-lock');
    expect(report.updateAvailable).toBe(false);
  });

  it('补丁编号有空洞时拒绝生成看似完整的 rebase 计划', async () => {
    const { root, repository, patches } = workspace();
    rmSync(join(patches, '0002-second.patch'));
    writeFileSync(join(patches, '0003-third.patch'), 'third\n');
    await expect(runUpstreamCheck({
      repository,
      chromiumRoot: root,
      fetchImpl: stableResponse('158.0.8127.91'),
    })).rejects.toThrow('期望 0002-');
  });

  it('上游响应和版本比较执行严格四段版本校验', async () => {
    const { root, repository } = workspace();
    await expect(runUpstreamCheck({
      repository,
      chromiumRoot: root,
      fetchImpl: stableResponse('158.0'),
    })).rejects.toThrow('非法 Chromium 完整版本号');
    expect(compareChromiumVersions('156.0.8078.91', '158.0.8127.91')).toBeLessThan(0);
    expect(compareChromiumVersions('158.0.8127.91', '156.0.8078.91')).toBeGreaterThan(0);
    expect(compareChromiumVersions('156.0.8078.91', '156.0.8078.91')).toBe(0);
  });
});
