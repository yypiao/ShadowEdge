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

export function createNetworkFailureHandler(
  report: (target: ProxyTunnelTarget, generation?: number) => void,
  getGeneration?: () => number,
): {
  requestWillBeSent(event: { requestId: string; request: { url: string } }): void;
  loadingFailed(event: { requestId: string; errorText: string; canceled?: boolean }): void;
  loadingFinished(event: { requestId: string }): void;
} {
  const requests = new Map<string, { target: ProxyTunnelTarget; generation?: number }>();
  return {
    requestWillBeSent: (event) => {
      const target = tunnelTargetForUrl(event.request.url);
      if (target) requests.set(event.requestId, { target, generation: getGeneration?.() });
      else requests.delete(event.requestId);
      if (requests.size > 4096) {
        const oldest = requests.keys().next().value as string | undefined;
        if (oldest) requests.delete(oldest);
      }
    },
    loadingFailed: (event) => {
      const request = requests.get(event.requestId);
      requests.delete(event.requestId);
      if (request && isPrimaryStreamFailure(event.errorText, event.canceled)) {
        if (request.generation === undefined) report(request.target);
        else report(request.target, request.generation);
      }
    },
    loadingFinished: (event) => { requests.delete(event.requestId); },
  };
}

/**
 * CDP 能看到 TLS 内部请求的最终网络错误，中继只负责按主机切换后续连接。
 * 不在中继解析或解密 HTTPS，也不重放可能已到达服务端的请求体。
 */
export async function installNetworkFailureFailover(
  context: BrowserContext,
  report: (target: ProxyTunnelTarget, generation?: number) => void,
  getGeneration?: () => number,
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
        const handler = createNetworkFailureHandler(report, getGeneration);
        session.on('Network.requestWillBeSent', handler.requestWillBeSent);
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
