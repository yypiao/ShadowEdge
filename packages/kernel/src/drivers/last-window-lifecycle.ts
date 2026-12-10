type CloseablePage = {
  isClosed(): boolean;
  once(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
};

type CloseablePageContext<P extends CloseablePage> = {
  on(event: 'page', listener: (page: P) => void): unknown;
  off(event: 'page', listener: (page: P) => void): unknown;
  pages(): readonly P[];
  close(): Promise<void>;
};

export interface LastWindowLifecycle {
  deactivate(): void;
}

/**
 * macOS 的 Chromium 在最后一个窗口关闭后默认继续驻留 Dock。
 * 环境实例不是可后台运行的主浏览器，因此在收到真实关窗事件且页面数归零时主动结束进程。
 */
export function installQuitWhenLastWindowClosed<P extends CloseablePage>(
  context: CloseablePageContext<P>,
  platform: NodeJS.Platform = process.platform,
): LastWindowLifecycle {
  if (platform !== 'darwin') {
    return { deactivate: () => undefined };
  }

  const activePages = new Set<P>();
  const closeListeners = new Map<P, () => void>();
  let closing = false;

  const attachPage = (page: P): void => {
    if (closing || page.isClosed() || activePages.has(page)) return;
    activePages.add(page);
    const onPageClosed = (): void => {
      activePages.delete(page);
      closeListeners.delete(page);
      if (closing) return;

      // 让同一窗口内多个 tab 的 close 事件先完成派发，再判断是否还剩窗口。
      queueMicrotask(() => {
        if (closing) return;
        for (const current of context.pages()) attachPage(current);
        if (activePages.size > 0) return;

        closing = true;
        context.off('page', attachPage);
        void context.close().catch(() => undefined);
      });
    };
    page.once('close', onPageClosed);
    closeListeners.set(page, onPageClosed);
  };

  const onPage = (page: P): void => {
    attachPage(page);
  };

  // 启动时已存在和后续新建的窗口/标签页都纳入计数；只有收到 close 事件才触发退出判断。
  context.on('page', onPage);
  for (const page of context.pages()) attachPage(page);

  return {
    deactivate: () => {
      if (closing) return;
      closing = true;
      context.off('page', onPage);
      for (const [page, listener] of closeListeners) page.off('close', listener);
      closeListeners.clear();
      activePages.clear();
    },
  };
}
