import type { BrowserContext, CDPSession, Page } from 'patchright';
import type { ProxyTunnelTarget } from '@shadowedge/core';

const STREAM_ERRORS = new Set([
  'net::ERR_CONNECTION_CLOSED',
  'net::ERR_CONNECTION_RESET',
  'net::ERR_EMPTY_RESPONSE',
  'net::ERR_TIMED_OUT',
  // 本地中继已返回 CONNECT 200 后，上游在 TLS 握手阶段断开也可能被 Chromium
  // 归并为 TUNNEL_CONNECTION_FAILED。若主备 CONNECT 都失败，中继已有 unavailable
  // 路由，reportPrimaryStreamFailure 不会把它覆盖成备用可用。
  'net::ERR_TUNNEL_CONNECTION_FAILED',
]);

interface RequestWillBeSentEvent {
  requestId: string;
  frameId?: string;
  loaderId?: string;
  type?: string;
  request: {
    url: string;
    method?: string;
    hasPostData?: boolean;
    postData?: string;
  };
}

interface NavigationRecord {
  frameId: string;
  url: string;
  documentKey: string;
  canRetry: boolean;
}

interface RequestRecord {
  target: ProxyTunnelTarget;
  generation?: number;
  responseReceived: boolean;
  navigation?: NavigationRecord;
}

export interface NavigationRetryRequest {
  requestId: string;
  frameId: string;
  url: string;
}

interface NetworkFailureHandlerOptions {
  mainFrameId?: string;
  retryNavigation?: (request: NavigationRetryRequest) => Promise<void>;
  /** 锁定主备链的 Tab 不参与全局自动切换，也不自动重开导航。 */
  shouldHandleFailure?: () => Promise<boolean>;
}

/** 只接受 Chromium 明确的网络层失败；业务状态码和取消请求不参与选路。 */
export function isPrimaryStreamFailure(errorText: string, canceled?: boolean): boolean {
  return canceled !== true && STREAM_ERRORS.has(errorText);
}

export function tunnelTargetForUrl(rawUrl: string): ProxyTunnelTarget | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      scheme: url.protocol === 'https:' ? 'https' : 'http',
    };
  } catch {
    return undefined;
  }
}

function rememberNavigation(set: Set<string>, key: string): void {
  if (set.has(key)) return;
  set.add(key);
  if (set.size > 1024) {
    const oldest = set.keys().next().value as string | undefined;
    if (oldest) set.delete(oldest);
  }
}

function documentKey(frameId: string, url: string): string {
  return `${frameId}\n${url}`;
}

export function createNetworkFailureHandler(
  report: (target: ProxyTunnelTarget, generation?: number) => void,
  getGeneration?: () => number,
  options: NetworkFailureHandlerOptions = {},
): {
  requestWillBeSent(event: RequestWillBeSentEvent): void;
  responseReceived(event: { requestId: string }): void;
  loadingFailed(event: { requestId: string; errorText: string; canceled?: boolean }): void;
  loadingFinished(event: { requestId: string }): void;
} {
  const requests = new Map<string, RequestRecord>();
  const unsafeNavigations = new Set<string>();
  const retriedNavigations = new Set<string>();
  const retriedDocuments = new Set<string>();

  return {
    requestWillBeSent: (event) => {
      const target = tunnelTargetForUrl(event.request.url);
      const navigationKey = event.loaderId ?? event.requestId;
      const isMainDocument = event.type === 'Document' && event.frameId !== undefined &&
        event.frameId === options.mainFrameId;
      const key = isMainDocument && event.frameId ? documentKey(event.frameId, event.request.url) : undefined;
      const alreadyRetriedDocument = key !== undefined && retriedDocuments.has(key);

      if (alreadyRetriedDocument) {
        // Chromium 的错误页与内部重试会产生新的 loaderId。按主框架 + URL 阻断，
        // 并把标记沿重定向链传播，避免每条新导航再次触发 Page.navigate。
        rememberNavigation(retriedNavigations, navigationKey);
      }

      const hasBody = event.request.hasPostData === true || event.request.postData !== undefined;
      if (isMainDocument && (event.request.method !== 'GET' || hasBody)) {
        // 重定向可复用 loaderId；POST 即使 303 成 GET，也仍属于不可重放的导航链。
        rememberNavigation(unsafeNavigations, navigationKey);
      }

      if (target) {
        const canRetry = isMainDocument && event.request.method === 'GET' && !hasBody &&
          !alreadyRetriedDocument && !unsafeNavigations.has(navigationKey) &&
          !retriedNavigations.has(navigationKey);
        requests.set(event.requestId, {
          target,
          generation: getGeneration?.(),
          responseReceived: false,
          navigation: isMainDocument && event.frameId && key
            ? { frameId: event.frameId, url: event.request.url, documentKey: key, canRetry }
            : undefined,
        });
      } else {
        requests.delete(event.requestId);
      }
      if (requests.size > 4096) {
        const oldest = requests.keys().next().value as string | undefined;
        if (oldest) requests.delete(oldest);
      }
    },
    responseReceived: (event) => {
      const request = requests.get(event.requestId);
      if (!request) return;
      request.responseReceived = true;
      // 收到响应后本次导航绝不重试；后续用户导航可重新获得一次自动恢复机会。
      if (request.navigation) retriedDocuments.delete(request.navigation.documentKey);
    },
    loadingFailed: (event) => {
      const request = requests.get(event.requestId);
      requests.delete(event.requestId);
      if (!request || !isPrimaryStreamFailure(event.errorText, event.canceled)) return;

      const handleFailure = (): void => {
        if (request.generation === undefined) report(request.target);
        else report(request.target, request.generation);

        const navigation = request.navigation;
        const retryNavigation = options.retryNavigation;
        if (!navigation?.canRetry || request.responseReceived || !retryNavigation) return;
        navigation.canRetry = false;
        rememberNavigation(retriedDocuments, navigation.documentKey);
        try {
          void retryNavigation({
            requestId: event.requestId,
            frameId: navigation.frameId,
            url: navigation.url,
          }).catch(() => undefined);
        } catch {
          // 调用失败时保留页面级标记，宁可不自动恢复，也不能形成重试循环。
        }
      };

      if (!options.shouldHandleFailure) {
        handleFailure();
        return;
      }
      void options.shouldHandleFailure()
        .then((allowed) => { if (allowed) handleFailure(); })
        .catch(() => undefined);
    },
    loadingFinished: (event) => { requests.delete(event.requestId); },
  };
}

/**
 * CDP 能看到 TLS 内部请求的最终网络错误，中继只负责按主机切换后续连接。
 * 仅顶层、无正文且尚未收到响应的 GET 导航自动重试一次；其它请求绝不重放。
 */
export async function installNetworkFailureFailover(
  context: BrowserContext,
  report: (target: ProxyTunnelTarget, generation?: number) => void,
  getGeneration?: () => number,
  shouldHandleFailure?: (page: Page) => Promise<boolean>,
): Promise<() => Promise<void>> {
  const sessions = new Map<Page, Promise<CDPSession | undefined>>();
  let closed = false;

  const attach = (page: Page): void => {
    if (closed || sessions.has(page)) return;
    const pending = (async (): Promise<CDPSession | undefined> => {
      try {
        const session = await context.newCDPSession(page);
        if (closed) {
          await session.detach().catch(() => undefined);
          return undefined;
        }
        let mainFrameId: string | undefined;
        try {
          const tree = await session.send('Page.getFrameTree');
          mainFrameId = tree.frameTree.frame.id;
        } catch {
          // 老内核缺少框架查询时保留错误上报，只关闭自动导航重试。
        }
        const handler = createNetworkFailureHandler(report, getGeneration, {
          mainFrameId,
          retryNavigation: mainFrameId ? async ({ url }) => {
            await session.send('Page.navigate', { url });
          } : undefined,
          shouldHandleFailure: shouldHandleFailure
            ? () => shouldHandleFailure(page)
            : undefined,
        });
        session.on('Network.requestWillBeSent', handler.requestWillBeSent);
        session.on('Network.responseReceived', handler.responseReceived);
        session.on('Network.loadingFailed', handler.loadingFailed);
        session.on('Network.loadingFinished', handler.loadingFinished);
        await session.send('Network.enable');
        return session;
      } catch {
        return undefined;
      }
    })();
    sessions.set(page, pending);
    void pending.then((session) => {
      if (!session) sessions.delete(page);
    });
    page.once('close', () => {
      const attached = sessions.get(page);
      sessions.delete(page);
      void attached?.then((session) => session?.detach().catch(() => undefined));
    });
  };

  for (const page of context.pages()) attach(page);
  context.on('page', attach);
  context.once('close', () => { closed = true; });

  return async () => {
    closed = true;
    const pendingSessions = [...sessions.values()];
    sessions.clear();
    const resolved = await Promise.all(pendingSessions);
    await Promise.all(resolved.map((session) => session?.detach().catch(() => undefined)));
  };
}
