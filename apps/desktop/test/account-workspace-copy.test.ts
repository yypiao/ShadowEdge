import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountsPage } from '../src/renderer/pages/AccountsPage.js';

describe('账号凭据页状态文案', () => {
  it('首次读取时统计显示未知，而不是误导性的零', () => {
    const html = renderToStaticMarkup(createElement(AccountsPage));
    const overview = html.match(/<section class="account-overview-grid"[\s\S]*?<\/section>/)?.[0] ?? '';

    expect(html).toContain('账号凭据');
    expect(html).toContain('正在读取账号凭据');
    expect(overview.match(/<strong>—<\/strong>/g)).toHaveLength(4);
    expect(overview).not.toContain('<strong>0</strong>');
    expect(html).not.toContain('还没有平台账号');
    expect(html).toContain('不代表平台已登录成功');
    expect(html).toContain('登录态备份也不代表当前会话仍然有效');
  });
});
