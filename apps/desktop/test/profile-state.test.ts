import { describe, expect, it } from 'vitest';
import type { BrowserOpfsEntrySnapshot, BrowserStorageState } from '@shadowedge/core';
import { countOpfsFiles, ensureContextHasPage, resolveStartupUrls, trackSessionCookies, withinOpfsBudget } from '../src/main/services/profile-state.js';

function stateWithOpfs(...origins: BrowserOpfsEntrySnapshot[][]): BrowserStorageState {
  return {
    cookies: [],
    origins: origins.map((opfs, index) => ({
      origin: `https://profile-${index}.example.com`,
      localStorage: [],
      opfs,
    })),
  };
}

describe('OPFS 快照安全预算', () => {
  it('文件数按全部 origin 汇总，不能通过拆站点绕过', () => {
    const first = Array.from({ length: 2000 }, (_, index): BrowserOpfsEntrySnapshot => ({
      path: `first/${index}.bin`, type: 'file', base64: 'AA==',
    }));
    const second: BrowserOpfsEntrySnapshot[] = [{ path: 'second.bin', type: 'file', base64: 'AA==' }];
    expect(countOpfsFiles(stateWithOpfs(first, second))).toBe(2001);
    expect(withinOpfsBudget(stateWithOpfs(first))).toBe(true);
    expect(withinOpfsBudget(stateWithOpfs(first, second))).toBe(false);
  });

  it('目录也计入条目预算，空文件与正常二进制内容保留', () => {
    const entries: BrowserOpfsEntrySnapshot[] = [
      { path: 'nested', type: 'directory' },
      { path: 'nested/state.bin', type: 'file', base64: Buffer.from([0, 255, 1]).toString('base64') },
    ];
    expect(withinOpfsBudget(stateWithOpfs(entries))).toBe(true);
    expect(countOpfsFiles(stateWithOpfs(entries))).toBe(1);
  });
});


describe('上次标签页恢复', () => {
  const state = (openTabs?: string[]): BrowserStorageState => ({
    cookies: [], origins: [], ...(openTabs === undefined ? {} : { openTabs }),
  });

  it('旧快照沿用预设启动页，新快照优先恢复实际上次标签页', () => {
    expect(resolveStartupUrls('https://ip.example/', ['https://preset.example/'], state())).toEqual([
      'https://ip.example/', 'https://preset.example/',
    ]);
    expect(resolveStartupUrls(
      'https://ip.example/',
      ['https://preset.example/'],
      state(['https://ip.example/', 'https://shop.example/orders', 'https://shop.example/orders']),
    )).toEqual(['https://ip.example/', 'https://shop.example/orders', 'https://shop.example/orders']);
  });

  it('记住用户清空业务标签页的选择，并忽略不可恢复地址', () => {
    expect(resolveStartupUrls('https://ip.example/', ['https://preset.example/'], state([])))
      .toEqual(['https://ip.example/']);
    expect(resolveStartupUrls(
      'https://ip.example/', [], state(['file:///etc/passwd', 'not-a-url', 'https://safe.example/']),
    )).toEqual(['https://ip.example/', 'https://safe.example/']);
  });
});


describe('持久化浏览器状态恢复', () => {
  it('临时恢复页创建前保留真实页面，避免关闭最后一页时退出浏览器', async () => {
    const pages: object[] = [];
    const context = {
      pages: () => pages,
      newPage: async () => {
        const page = {};
        pages.push(page);
        return page;
      },
    };

    await ensureContextHasPage(context);
    await ensureContextHasPage(context);

    expect(pages).toHaveLength(1);
  });

  it('导航后增量保存会话 Cookie，关闭跟踪后不再写入旧快照', async () => {
    class FakePage {
      private readonly listeners = new Set<() => void>();
      on(_event: 'framenavigated', listener: () => void): void { this.listeners.add(listener); }
      off(_event: 'framenavigated', listener: () => void): void { this.listeners.delete(listener); }
      navigate(): void { for (const listener of this.listeners) listener(); }
    }
    class FakeContext {
      readonly page = new FakePage();
      private readonly pageListeners = new Set<(page: FakePage) => void>();
      readonly closeListeners = new Set<() => void>();
      cookieJar: BrowserStorageState['cookies'] = [];
      pages(): FakePage[] { return [this.page]; }
      async cookies(): Promise<BrowserStorageState['cookies']> { return this.cookieJar; }
      on(event: 'page', listener: (page: FakePage) => void): void;
      on(event: 'close', listener: () => void): void;
      on(event: 'page' | 'close', listener: ((page: FakePage) => void) | (() => void)): void {
        if (event === 'page') this.pageListeners.add(listener as (page: FakePage) => void);
        else this.closeListeners.add(listener as () => void);
      }
      off(event: 'page', listener: (page: FakePage) => void): void;
      off(event: 'close', listener: () => void): void;
      off(event: 'page' | 'close', listener: ((page: FakePage) => void) | (() => void)): void {
        if (event === 'page') this.pageListeners.delete(listener as (page: FakePage) => void);
        else this.closeListeners.delete(listener as () => void);
      }
    }
    const context = new FakeContext();
    const page = context.page;
    const saved: BrowserStorageState['cookies'][] = [];
    const dispose = trackSessionCookies(context, (value) => saved.push(value));
    await expect.poll(() => saved.length).toBe(1);

    context.cookieJar = [{
      name: 'shop_session', value: 'alice', domain: 'shop.test', path: '/', expires: -1,
      httpOnly: true, secure: true, sameSite: 'Lax',
    }];
    page.navigate();
    await expect.poll(() => saved.at(-1)?.[0]?.value, { timeout: 3000 }).toBe('alice');
    const count = saved.length;
    dispose();
    for (const listener of context.closeListeners) listener();
    page.navigate();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(saved.length).toBe(count);
  });
});
