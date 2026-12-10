import { describe, expect, it, vi } from 'vitest';
import { installQuitWhenLastWindowClosed } from '../src/drivers/last-window-lifecycle.js';

interface FakePage {
  isClosed(): boolean;
  once(event: 'close', listener: () => void): void;
  off(event: 'close', listener: () => void): void;
  close(): void;
}

interface FakeContext {
  on(event: 'page', listener: (page: FakePage) => void): void;
  off(event: 'page', listener: (page: FakePage) => void): void;
  pages(): FakePage[];
  close(): Promise<void>;
}

function createPage(): FakePage {
  const listeners = new Set<() => void>();
  let closed = false;
  return {
    isClosed: () => closed,
    once: (_event, listener) => listeners.add(listener),
    off: (_event, listener) => listeners.delete(listener),
    close: () => {
      closed = true;
      for (const listener of [...listeners]) listener();
    },
  };
}

function createContext(initialPages: FakePage[] = []): FakeContext {
  const pageListeners = new Set<(page: FakePage) => void>();
  let pages = [...initialPages];
  for (const page of initialPages) {
    const closePage = page.close.bind(page);
    page.close = () => {
      // Playwright 的上下文页面列表可能晚于 page close 事件更新。
      closePage();
    };
  }
  const close = vi.fn(async () => {
    const closingPages = pages;
    pages = [];
    for (const page of closingPages) page.close();
  });
  return {
    on: (_event, listener) => pageListeners.add(listener),
    off: (_event, listener) => pageListeners.delete(listener),
    pages: () => pages,
    close,
  };
}

describe('macOS 最后窗口生命周期', () => {
  it('最后一个页面关闭时结束浏览器进程', async () => {
    const page = createPage();
    const context = createContext([page]);
    const lifecycle = installQuitWhenLastWindowClosed(context, 'darwin');

    page.close();
    await Promise.resolve();

    expect(context.close).toHaveBeenCalledOnce();
    lifecycle.deactivate();
  });

  it('仍有页面时保持浏览器运行', async () => {
    const first = createPage();
    const second = createPage();
    const context = createContext([first, second]);
    installQuitWhenLastWindowClosed(context, 'darwin');

    first.close();
    await Promise.resolve();

    expect(context.close).not.toHaveBeenCalled();
  });

  it('页面列表延迟移除已关闭页面时仍能退出', async () => {
    const page = createPage();
    const context = createContext([page]);
    installQuitWhenLastWindowClosed(context, 'darwin');

    page.close();
    await Promise.resolve();

    expect(context.close).toHaveBeenCalledOnce();
  });

  it('主动关闭时先停用监听，避免重复关闭', async () => {
    const page = createPage();
    const context = createContext([page]);
    const lifecycle = installQuitWhenLastWindowClosed(context, 'darwin');

    lifecycle.deactivate();
    page.close();
    await Promise.resolve();

    expect(context.close).not.toHaveBeenCalled();
  });

  it('非 macOS 保持 Chromium 原有生命周期', async () => {
    const page = createPage();
    const context = createContext([page]);
    const lifecycle = installQuitWhenLastWindowClosed(context, 'linux');

    page.close();
    await Promise.resolve();

    expect(context.close).not.toHaveBeenCalled();
    lifecycle.deactivate();
  });
});
