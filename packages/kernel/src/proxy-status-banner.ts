import type { ProfileProxyStatus } from '@shadowedge/core';
import type { BrowserContext, Page } from 'patchright';

const BANNER_KEY = '__shadowedgeProxyStatusRender__';
const BANNER_QUERY_KEY = '__shadowedgeProxyStatusQuery__';

export function proxyStatusMessage(status: ProfileProxyStatus): string {
  const route = status.routes.find((item) => item.active === 'backup' && item.backupExitIp);
  const ip = route?.backupExitIp ? ` · 备用 IP：${route.backupExitIp}`
    : status.backupExitStatus === 'retry-scheduled' ? ' · 备用 IP 暂未确认 · 后台重试中'
      : status.backupExitStatus === 'checking' ? ' · 备用 IP 确认中' : ' · IP 确认中';
  if (status.active === 'backup') return `⚠ 主代理不可用，已启用备用代理${ip}`;
  if (status.active === 'partial-backup') {
    return `⚠ 部分资源使用备用代理 · ${status.switchedHostCount} 个主机已切换${ip}`;
  }
  if (status.active === 'unavailable') return '⚠ 主备代理均无法连接，请检查代理链路并重启环境';
  return '';
}

function bannerInit(key: string, queryKey: string): void {
  const render = (raw: unknown): void => {
    const text = typeof raw === 'string' ? raw : '';
    const mount = (): void => {
      let host = document.querySelector<HTMLElement>('[data-shadowedge-proxy-status]');
      if (!text) {
        host?.remove();
        return;
      }
      if (!host) {
        host = document.createElement('div');
        host.dataset.shadowedgeProxyStatus = 'true';
        host.attachShadow({ mode: 'open' });
        (document.body ?? document.documentElement).append(host);
      }
      const root = host.shadowRoot;
      if (!root) return;
      root.innerHTML = '';
      const bar = document.createElement('div');
      bar.textContent = text;
      bar.setAttribute('role', 'alert');
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:9px 16px;background:#9a3412;color:#fff;font:13px/1.4 system-ui,sans-serif;text-align:center;pointer-events:none;';
      root.append(bar);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
    } else mount();
  };
  Reflect.set(window, key, render);
  const refresh = (): void => {
    const query: unknown = Reflect.get(window, queryKey);
    if (typeof query === 'function') {
      void Promise.resolve(query()).then(render).catch(() => undefined);
    }
  };
  refresh();
  // Patchright 的绑定与新文档脚本可能分属不同注入批次，DOMContentLoaded 时再取一次。
  document.addEventListener('DOMContentLoaded', refresh, { once: true });
}

export async function installProxyStatusBanner(
  context: BrowserContext,
): Promise<(status: ProfileProxyStatus) => Promise<void>> {
  let current: ProfileProxyStatus | undefined;
  // 新标签页和同页导航都会执行初始化脚本；从主进程读取该 context 自己的最新状态。
  await context.exposeFunction(BANNER_QUERY_KEY, () => current ? proxyStatusMessage(current) : '');
  // Patchright 对函数参数形式的重载兼容不一致；与指纹注入一致，显式传 content。
  const content = `(${bannerInit.toString()})(${JSON.stringify(BANNER_KEY)},${JSON.stringify(BANNER_QUERY_KEY)})`;
  await context.addInitScript({ content });

  const paint = async (): Promise<void> => {
    if (!current) return;
    const text = proxyStatusMessage(current);
    await Promise.all(context.pages().map(async (page) => {
      await page.evaluate(({ key, value }) => {
        const render: unknown = Reflect.get(window, key);
        if (typeof render === 'function') render(value);
      // Patchright 默认 evaluate 在隔离世界；初始化脚本和提示宿主位于主世界。
      }, { key: BANNER_KEY, value: text }, undefined, false).catch(() => undefined);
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
