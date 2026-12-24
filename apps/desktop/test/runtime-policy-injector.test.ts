import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  injectTeamBookmarks,
  mergeStorageCookies,
  normalizeImportedCookies,
  prepareSecurityGuardExtension,
  redactDiagnosticText,
} from '../src/main/services/runtime-policy-injector.js';

describe('runtime-policy-injector', () => {
  it('generates MV3 security guard extension and patches DevTools preference', () => {
    const dir = mkdtempSync(join(tmpdir(), 'se-guard-'));
    try {
      const extDir = prepareSecurityGuardExtension(dir, {
        disableDevTools: true,
        urlBlocklist: ['/finance/payout'],
        urlAllowlist: [],
        domBlockRules: [{ id: 'r1', name: 'hide withdraw', hostGlob: '*', selector: '.withdraw-btn', action: 'hide' }],
      });
      expect(extDir).toBeTruthy();
      const manifest = JSON.parse(readFileSync(join(extDir!, 'manifest.json'), 'utf8')) as { manifest_version: number };
      expect(manifest.manifest_version).toBe(3);
      const guard = readFileSync(join(extDir!, 'guard.js'), 'utf8');
      expect(guard).toContain('/finance/payout');
      expect(guard).toContain('.withdraw-btn');

      const prefs = JSON.parse(readFileSync(join(dir, 'Default', 'Preferences'), 'utf8')) as { devtools: { disabled: boolean } };
      expect(prefs.devtools.disabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('injects team bookmarks while preserving existing personal bookmarks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'se-bm-'));
    try {
      mkdirSync(join(dir, 'Default'), { recursive: true });
      writeFileSync(
        join(dir, 'Default', 'Bookmarks'),
        JSON.stringify({
          version: 1,
          roots: {
            bookmark_bar: {
              id: '1',
              name: 'Bookmarks bar',
              type: 'folder',
              children: [{ id: '10', name: '我的个人书签', type: 'url', url: 'https://example.com' }],
            },
            other: { id: '2', name: 'Other', type: 'folder', children: [] },
            synced: { id: '3', name: 'Mobile', type: 'folder', children: [] },
          },
        }),
      );

      injectTeamBookmarks(dir, [
        { id: 'b1', title: 'TikTok Seller', url: 'https://seller.tiktok.com', folder: '团队常用', sortOrder: 0 },
      ]);

      const updated = JSON.parse(readFileSync(join(dir, 'Default', 'Bookmarks'), 'utf8')) as {
        roots: { bookmark_bar: { children: Array<{ name: string; children?: Array<{ name: string }> }> } };
      };
      const names = updated.roots.bookmark_bar.children.map((c) => c.name);
      expect(names).toContain('团队共享书签');
      expect(names).toContain('我的个人书签');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes and merges ZiNiao/EditThisCookie JSON cookies', () => {
    const raw = JSON.stringify([
      { name: 'sid', value: 'abc', domain: '.tiktok.com', path: '/', expirationDate: 1900000000, sameSite: 'no_restriction', httpOnly: true },
      { name: '', value: 'bad', domain: '' },
    ]);
    const { cookies, skipped } = normalizeImportedCookies(raw);
    expect(cookies).toHaveLength(1);
    expect(skipped).toBe(1);
    expect(cookies[0]?.sameSite).toBe('None');
    expect(cookies[0]?.secure).toBe(true);

    const merged = mergeStorageCookies(
      { cookies: [{ name: 'old', value: '1', domain: '.amazon.com', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' }], origins: [] },
      cookies,
    );
    expect(merged.cookies).toHaveLength(2);
  });

  it('redacts tokens, proxy credentials, and secrets from diagnostic log tails', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJFUzI1NiJ9.secret.sig',
      'Connecting socks5://alice:MyPass123@1.2.3.4:1080',
      'cookie=session_xyz password=supersecret',
    ].join('\n');
    const cleaned = redactDiagnosticText(raw);
    expect(cleaned).not.toContain('eyJhbGciOiJFUzI1NiJ9');
    expect(cleaned).not.toContain('MyPass123');
    expect(cleaned).not.toContain('session_xyz');
    expect(cleaned).not.toContain('supersecret');
    expect(cleaned).toContain('[REDACTED]');
  });
});
