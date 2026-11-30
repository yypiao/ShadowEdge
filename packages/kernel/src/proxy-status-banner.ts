import type { ProfileProxyStatus } from '@shadowedge/core';
import type { BrowserContext, Page } from 'patchright';

const TITLE_RENDER_KEY = '__shadowedgeProxyTitleRender__';
const TITLE_QUERY_KEY = '__shadowedgeProxyTitleQuery__';

/** 标签页只承载紧凑状态；出口 IP、失败域名和恢复操作留在主应用，避免长标题被截断。 */
export function proxyStatusTitle(status: ProfileProxyStatus): string {
  if (status.active === 'backup') return '⚠ 备用代理';
  if (status.active === 'unavailable') return '⚠ 代理不可用';
  return '';
}

function titleInit(renderKey: string, queryKey: string): void {
  let prefix = '';
  let originalTitle = document.title;
  let lastWrittenTitle = document.title;

  const applyTitle = (): void => {
    const next = prefix ? (originalTitle ? `${prefix} · ${originalTitle}` : prefix) : originalTitle;
    if (document.title === next) return;
    lastWrittenTitle = next;
    document.title = next;
  };
  const render = (raw: unknown): void => {
    const current = document.title;
    // 网站在两次状态绘制之间改过标题时，以网站的新标题为准，不剥离其中的相似文字。
    if (current !== lastWrittenTitle) originalTitle = current;
    prefix = typeof raw === 'string' ? raw : '';
    applyTitle();
  };
  const syncWebsiteTitle = (): void => {
    const current = document.title;
    if (current === lastWrittenTitle) return;
    originalTitle = current.startsWith(lastWrittenTitle) && lastWrittenTitle !== current
      ? originalTitle + current.slice(lastWrittenTitle.length)
      : current;
    applyTitle();
  };
  const titleObserver = new MutationObserver(syncWebsiteTitle);
  const observeTitle = (): void => {
    titleObserver.disconnect();
    const title = document.querySelector('title');
    if (title) titleObserver.observe(title, { childList: true, characterData: true, subtree: true });
  };
  const headObserver = new MutationObserver(() => {
    observeTitle();
    syncWebsiteTitle();
  });
  const mount = (): void => {
    observeTitle();
    if (document.head) headObserver.observe(document.head, { childList: true });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else mount();

  Reflect.set(window, renderKey, render);
  const refresh = (): void => {
    const query: unknown = Reflect.get(window, queryKey);
    if (typeof query === 'function') {
      void Promise.resolve(query()).then((value) => {
        observeTitle();
        render(value);
      }).catch(() => undefined);
    }
  };
  refresh();
  // Patchright 的绑定与新文档脚本可能分属不同注入批次，DOMContentLoaded 时再取一次。
  document.addEventListener('DOMContentLoaded', refresh, { once: true });
}

export async function installProxyStatusTitle(
  context: BrowserContext,
): Promise<(status: ProfileProxyStatus) => Promise<void>> {
  let current: ProfileProxyStatus | undefined;
  // 新标签页和同页导航都会执行初始化脚本；从主进程读取该 context 自己的最新状态。
  await context.exposeFunction(TITLE_QUERY_KEY, () => current ? proxyStatusTitle(current) : '');
  // Patchright 对函数参数形式的重载兼容不一致；与指纹注入一致，显式传 content。
  const content = `(${titleInit.toString()})(${JSON.stringify(TITLE_RENDER_KEY)},${JSON.stringify(TITLE_QUERY_KEY)})`;
  await context.addInitScript({ content });

  const paint = async (): Promise<void> => {
    if (!current) return;
    const text = proxyStatusTitle(current);
    await Promise.all(context.pages().map(async (page) => {
      await page.evaluate(({ key, value }) => {
        const render: unknown = Reflect.get(window, key);
        if (typeof render === 'function') render(value);
      // Patchright 默认 evaluate 在隔离世界；初始化脚本位于主世界。
      }, { key: TITLE_RENDER_KEY, value: text }, undefined, false).catch(() => undefined);
    }));
  };
  // 路由与出口探测会连续产生事件；串行绘制避免较慢的旧绘制覆盖最新状态。
  let paintQueue = Promise.resolve();
  const queuePaint = (): Promise<void> => {
    paintQueue = paintQueue.then(paint, paint);
    return paintQueue;
  };
  const watch = (page: Page): void => {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) void queuePaint();
    });
  };
  for (const page of context.pages()) watch(page);
  context.on('page', (page) => {
    watch(page);
    void queuePaint();
  });
  return async (status) => {
    current = status;
    await queuePaint();
  };
}
