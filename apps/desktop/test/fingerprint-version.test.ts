import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CURRENT_FINGERPRINT_INJECTION_VERSION,
  type BrowserProfile,
} from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { ProfileRepository } from '../src/main/services/profile-repository.js';

function makeProfile(): BrowserProfile {
  const now = new Date().toISOString();
  return {
    id: 'fingerprint-version-profile',
    orgId: 'local',
    name: '版本固定环境',
    tags: [],
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: 'fingerprint-version-profile' }),
    ownerId: 'local-user',
    sharedWith: [],
    storage: { userDataDir: 'profiles/fingerprint-version-profile' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
}

describe('环境注入算法版本持久化', () => {
  let dir: string;
  let path: string;
  let handle: ShadowEdgeDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadowedge-fingerprint-version-'));
    path = join(dir, 'workspace.db');
    handle = openDatabase(path);
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('K1.1 前环境读取和保存时明确归为 v1，画像 JSON 保持原样', () => {
    const source = makeProfile();
    const portrait = JSON.stringify(source.fingerprint);
    const profiles = new ProfileRepository(handle);
    profiles.save(source);

    const restored = profiles.get(source.id);
    expect(restored?.injectionVersion).toBe(CURRENT_FINGERPRINT_INJECTION_VERSION);
    expect(JSON.stringify(restored?.fingerprint)).toBe(portrait);
    const stored = handle.db.prepare(
      'SELECT injection_version FROM profiles WHERE id = ?',
    ).get(source.id);
    expect(stored).toEqual({ injection_version: 'v1' });
  });

  it('migration 26 回填旧环境，重开后仍固定 v1', () => {
    const profiles = new ProfileRepository(handle);
    profiles.save(makeProfile());
    handle.close();

    const legacy = new DatabaseSync(path);
    legacy.exec('ALTER TABLE profiles DROP COLUMN injection_version');
    legacy.prepare('DELETE FROM schema_migrations WHERE id = 26').run();
    legacy.close();

    handle = openDatabase(path);
    const restored = new ProfileRepository(handle).get('fingerprint-version-profile');
    expect(restored?.injectionVersion).toBe('v1');
    expect(handle.db.prepare(
      'SELECT injection_version FROM profiles WHERE id = ?',
    ).get('fingerprint-version-profile')).toEqual({ injection_version: 'v1' });
  });

  it('数据库出现未知算法时拒绝读取，不能静默换用当前脚本', () => {
    const profiles = new ProfileRepository(handle);
    profiles.save(makeProfile());
    handle.db.prepare('UPDATE profiles SET injection_version = ? WHERE id = ?').run(
      'future-v9',
      'fingerprint-version-profile',
    );
    expect(() => profiles.get('fingerprint-version-profile')).toThrowError(
      expect.objectContaining({ code: 'E_FINGERPRINT_VERSION_UNSUPPORTED' }),
    );
  });
});
