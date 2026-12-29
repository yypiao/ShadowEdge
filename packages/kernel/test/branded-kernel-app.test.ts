import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateFingerprint } from '@shadowedge/fingerprint';
import type { BrowserProfile } from '@shadowedge/core';
import { ensureProfileBrandedKernelApp } from '../src/branded-kernel-app.js';

describe.skipIf(process.platform !== 'darwin')('macOS 环境品牌外壳', () => {
  it('为每个环境生成带实例名的轻量 .app', () => {
    const root = mkdtempSync(join(tmpdir(), 'juejie-brand-'));
    try {
      const sourceApp = join(root, 'Chromium.app');
      const contents = join(sourceApp, 'Contents');
      const macOs = join(contents, 'MacOS');
      const resources = join(contents, 'Resources');
      const frameworks = join(contents, 'Frameworks');
      const sourceExecutable = join(macOs, 'Chromium');
      const userDataDir = join(root, 'profiles', 'p1');
      for (const dir of [macOs, resources, frameworks, userDataDir]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(sourceExecutable, '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(join(contents, 'PkgInfo'), 'APPL????');
      writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Chromium</string>
<key>CFBundleDisplayName</key><string>Chromium</string>
<key>CFBundleIdentifier</key><string>org.chromium.Chromium</string>
<key>CFBundleExecutable</key><string>Chromium</string>
</dict></plist>`);
      // 模拟 Native Messaging 子进程继承主控浏览器 LSFileQuarantineEnabled 给外壳打上隔离属性
      spawnSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0081;6b33ca52;JueJie;', sourceExecutable]);
      const now = new Date().toISOString();
      const profile: BrowserProfile = {
        id: 'profile/1',
        orgId: 'local',
        name: '英国 EN3',
        kernel: 'chromium-patched',
        fingerprint: generateFingerprint({ seed: 'brand-test' }),
        ownerId: 'local-user',
        sharedWith: [],
        storage: { userDataDir },
        startupUrls: [],
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };

      const target = ensureProfileBrandedKernelApp(sourceExecutable, profile);
      const appPath = join(userDataDir, '.juejie-app', 'JueJie-profile-1.app');
      expect(target).toBe(join(appPath, 'Contents', 'MacOS', 'Chromium'));
      expect(statSync(sourceExecutable).ino).not.toBe(statSync(target).ino);
      const plist = readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8');
      expect(plist).toContain('<string>JueJie · 英国 EN3</string>');
      expect(plist).toContain('<string>com.juejie.environment.profile-1</string>');
      const signature = spawnSync('/usr/bin/codesign', ['--verify', '--strict', appPath]);
      expect(signature.status, signature.stderr.toString()).toBe(0);
      const quarantineCheck = spawnSync('/usr/bin/xattr', ['-pr', 'com.apple.quarantine', appPath]);
      expect(quarantineCheck.status).not.toBe(0);
      const localState = JSON.parse(readFileSync(join(userDataDir, 'Local State'), 'utf8'));
      expect(localState.profile.info_cache.Default.name).toBe('JueJie');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
