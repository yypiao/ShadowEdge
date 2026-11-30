import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { applyMacDockProfileAppearance } from '../src/mac-dock-tile.js';
import { PatchrightDriver } from '../src/drivers/patchright.js';
import type { RunningInstance } from '../src/driver.js';

const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && process.platform === 'darwin';

function makeProfile(id: string, name: string, userDataDir: string): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id, orgId: 'local', name, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: `dock-${id}` }), ownerId: 'local', sharedWith: [],
    storage: { userDataDir, remoteRevision: 0, syncMode: 'local-only' }, startupUrls: [],
    status: 'idle', createdAt: now, updatedAt: now,
  };
}

describe.skipIf(!SMOKE)('macOS 程序坞实例外观', () => {
  let dir = '';
  const instances: RunningInstance[] = [];
  afterEach(async () => {
    await Promise.all(instances.splice(0).map((instance) => instance.close()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('不同浏览器进程分别设置自身图标和短名称', async () => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-dock-smoke-'));
    const driver = new PatchrightDriver();
    const cases = [
      { id: 'uk', name: '英国POP', appearance: { icon: 'store', color: 'purple', label: 'UK-01' } },
      { id: 'us', name: '美国3 · Amazon', appearance: { icon: 'briefcase', color: 'orange', label: 'US-03' } },
      { id: 'default', name: '默认钧界', appearance: undefined },
    ] as const;
    for (const item of cases) {
      const profile = { ...makeProfile(item.id, item.name, join(dir, item.id)), appearance: item.appearance };
      const instance = await driver.launch({ profile, options: { profileId: item.id } });
      instances.push(instance);
      expect(await applyMacDockProfileAppearance(instance.getContext!(), profile)).toBe(true);
    }
    expect(instances).toHaveLength(cases.length);
  }, 30000);
});
