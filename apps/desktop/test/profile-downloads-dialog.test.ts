import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { ProfileDownloadsDialog } from '../src/renderer/components/ProfileDownloadsDialog.js';

const now = '2026-12-20T10:00:00.000Z';
const profile: BrowserProfile = {
  id: 'download-dialog',
  orgId: 'local',
  name: 'download-dialog',
  kernel: 'chromium-patched',
  fingerprint: generateFingerprint({ seed: 'download-dialog' }),
  ownerId: 'local-user',
  sharedWith: [],
  storage: { userDataDir: 'profiles/download-dialog' },
  startupUrls: [],
  status: 'idle',
  createdAt: now,
  updatedAt: now,
};

describe('ProfileDownloadsDialog', () => {
  it('首屏展示 loading，并禁用需要运行环境的下载页操作', () => {
    const html = renderToStaticMarkup(createElement(ProfileDownloadsDialog, {
      profile,
      onClose: () => undefined,
    }));

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('正在读取下载记录…');
    expect(html).toContain('环境未运行');
    expect(html).toContain('下载记录');
  });
});
