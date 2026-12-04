import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE_BACKUP_PROXY_ID, DEFAULT_PROFILE_PROXY_ID, DIRECT_PROXY_ID } from '@shadowedge/core';
import { CreateProfileDialog } from '../src/renderer/components/CreateProfileDialog.js';

describe('新建环境默认网络出口', () => {
  it('默认选中宿主机直连主线路和本机系统代理备用线路', () => {
    const html = renderToStaticMarkup(
      createElement(CreateProfileDialog, {
        onClose: () => undefined,
        onCreated: () => undefined,
      }),
    );
    const primarySelect =
      html.match(/<select[^>]*aria-label="主代理"[\s\S]*?<\/select>/)?.[0] ?? '';
    const backupSelect =
      html.match(/<select[^>]*aria-label="备用代理"[\s\S]*?<\/select>/)?.[0] ?? '';
    expect(primarySelect).toContain(`value="${DEFAULT_PROFILE_PROXY_ID}" selected`);
    expect(primarySelect).toContain(`value="${DIRECT_PROXY_ID}"`);
    expect(backupSelect).toContain(`value="${DEFAULT_PROFILE_BACKUP_PROXY_ID}" selected`);
    expect(backupSelect).not.toContain('disabled=""');
  });
});
