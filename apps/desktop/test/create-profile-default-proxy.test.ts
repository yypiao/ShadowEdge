import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE_BACKUP_PROXY_ID, DEFAULT_PROFILE_PROXY_ID, DIRECT_PROXY_ID } from '@shadowedge/core';
import { CreateProfileDialog } from '../src/renderer/components/CreateProfileDialog.js';

describe('新建环境默认模式与网络出口', () => {
  it('默认优先推荐托管设备模式，隐藏底层代理与指纹细节', () => {
    const html = renderToStaticMarkup(
      createElement(CreateProfileDialog, {
        onClose: () => undefined,
        onCreated: () => undefined,
      }),
    );
    expect(html).toContain('购买 / 分配托管设备');
    expect(html).toContain('官方推荐');
    expect(html).not.toContain('aria-label="主代理"');
  });

  it('自定义模式下默认选中宿主机直连主线路和本机系统代理备用线路', () => {
    const html = renderToStaticMarkup(
      createElement(CreateProfileDialog, {
        onClose: () => undefined,
        onCreated: () => undefined,
        initialMode: 'custom',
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
