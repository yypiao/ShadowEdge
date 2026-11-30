import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { allRows, openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { normalizeCreateInput, normalizeUpdateInput } from '../src/main/services/profile-input.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';

describe('实例个性化配置', () => {
  let handle: ShadowEdgeDb | undefined;
  let dir = '';
  afterEach(() => {
    handle?.close();
    handle = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('规范化短名称并持久化图标、主题色', () => {
    handle = openDatabase(':memory:');
    const repository = new ProfileRepository(handle);
    const now = new Date().toISOString();
    const input = normalizeCreateInput({
      name: '英国 POP',
      appearance: { icon: 'store', color: 'purple', label: '  UK-01  ' },
    });
    const profile: BrowserProfile = {
      id: 'appearance-one', orgId: 'local', name: input.name, appearance: input.appearance,
      kernel: 'chromium-patched', fingerprint: generateFingerprint({ seed: 'appearance-one' }),
      ownerId: 'local', sharedWith: [],
      storage: { userDataDir: '/tmp/appearance-one', remoteRevision: 0, syncMode: 'local-only' },
      startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
    };
    repository.save(profile);
    expect(repository.get(profile.id)?.appearance).toEqual({ icon: 'store', color: 'purple', label: 'UK-01' });

    const update = normalizeUpdateInput({
      appearance: { icon: 'rocket', color: 'teal', label: '' },
    });
    repository.save({ ...profile, appearance: update.appearance });
    expect(repository.get(profile.id)?.appearance).toEqual({ icon: 'rocket', color: 'teal', label: undefined });
  });

  it('超长短名称与旧数据库迁移安全', () => {
    expect(() => normalizeUpdateInput({
      appearance: { icon: 'star', color: 'blue', label: '超'.repeat(25) },
    })).toThrow('实例短名称不能超过 24 个字符');

    dir = mkdtempSync(join(tmpdir(), 'shadowedge-appearance-migration-'));
    const path = join(dir, 'legacy.db');
    const legacy = openDatabase(path);
    legacy.db.prepare('DELETE FROM schema_migrations WHERE id = 18').run();
    legacy.db.exec('ALTER TABLE profiles DROP COLUMN appearance');
    legacy.close();

    handle = openDatabase(path);
    const columns = allRows<{ name: string }>(handle.db, 'PRAGMA table_info(profiles)').map((column) => column.name);
    expect(columns).toContain('appearance');
  });
});
