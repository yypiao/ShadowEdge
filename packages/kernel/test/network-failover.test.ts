import { describe, expect, it, vi } from 'vitest';
import type { ProxyTunnelTarget } from '@shadowedge/core';
import {
  createNetworkFailureHandler,
  isPrimaryStreamFailure,
  tunnelTargetForUrl,
} from '../src/network-failover.js';

describe('Chromium 网络错误主备分流', () => {
  it('接受明确的传流与隧道错误，不处理取消、证书或 HTTP 业务错误', () => {
    for (const error of [
      'net::ERR_CONNECTION_CLOSED', 'net::ERR_CONNECTION_RESET', 'net::ERR_EMPTY_RESPONSE', 'net::ERR_TIMED_OUT',
      'net::ERR_TUNNEL_CONNECTION_FAILED',
    ]) expect(isPrimaryStreamFailure(error)).toBe(true);
    expect(isPrimaryStreamFailure('net::ERR_CONNECTION_CLOSED', true)).toBe(false);
    expect(isPrimaryStreamFailure('net::ERR_CERT_AUTHORITY_INVALID')).toBe(false);
    expect(isPrimaryStreamFailure('HTTP 503')).toBe(false);
  });

  it('只提取主机、端口和 scheme，不保留上传 query、hash 或凭据', () => {
    expect(tunnelTargetForUrl('https://user:pass@Example.COM.:443/upload?FileSize=10#private')).toEqual({
      host: 'example.com.', port: 443, scheme: 'https',
    });
    expect(tunnelTargetForUrl('http://example.com/upload')).toEqual({ host: 'example.com', port: 80, scheme: 'http' });
    expect(tunnelTargetForUrl('https://[2001:DB8::1]/upload')).toEqual({ host: '2001:db8::1', port: 443, scheme: 'https' });
    expect(tunnelTargetForUrl('file:///tmp/private.mp4')).toBeUndefined();
    expect(tunnelTargetForUrl('not a url')).toBeUndefined();
  });

  it('请求失败只上报一次，已完成、已取消和未知请求不触发', () => {
    const report = vi.fn<(target: ProxyTunnelTarget) => void>();
    const handler = createNetworkFailureHandler(report);
    handler.requestWillBeSent({ requestId: 'upload', request: { url: 'https://video.test/ApplyUploadInner?secret=1' } });
    handler.loadingFailed({ requestId: 'upload', errorText: 'net::ERR_CONNECTION_CLOSED' });
    handler.loadingFailed({ requestId: 'upload', errorText: 'net::ERR_CONNECTION_CLOSED' });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ host: 'video.test', port: 443, scheme: 'https' });

    handler.requestWillBeSent({ requestId: 'done', request: { url: 'https://seller.test/api' } });
    handler.loadingFinished({ requestId: 'done' });
    handler.loadingFailed({ requestId: 'done', errorText: 'net::ERR_CONNECTION_RESET' });
    handler.requestWillBeSent({ requestId: 'cancel', request: { url: 'https://seller.test/api' } });
    handler.loadingFailed({ requestId: 'cancel', errorText: 'net::ERR_CONNECTION_CLOSED', canceled: true });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('失败事件携带请求发起时的决策世代，切回前的在途请求可被中继丢弃', () => {
    const report = vi.fn<(target: ProxyTunnelTarget, generation?: number) => void>();
    let generation = 7;
    const handler = createNetworkFailureHandler(report, () => generation);
    handler.requestWillBeSent({ requestId: 'old-upload', request: { url: 'https://video.test/upload' } });
    generation = 8;
    handler.requestWillBeSent({ requestId: 'new-upload', request: { url: 'https://video.test/upload' } });
    handler.loadingFailed({ requestId: 'old-upload', errorText: 'net::ERR_CONNECTION_CLOSED' });
    handler.loadingFailed({ requestId: 'new-upload', errorText: 'net::ERR_CONNECTION_CLOSED' });
    expect(report).toHaveBeenNthCalledWith(1, { host: 'video.test', port: 443, scheme: 'https' }, 7);
    expect(report).toHaveBeenNthCalledWith(2, { host: 'video.test', port: 443, scheme: 'https' }, 8);
  });

  it('本地 CONNECT 成功但上游 TLS 断开时，按当前请求主机切换后续连接', () => {
    const report = vi.fn<(target: ProxyTunnelTarget) => void>();
    const handler = createNetworkFailureHandler(report);
    handler.requestWillBeSent({ requestId: 'sdk', request: { url: 'https://mssdk-sg.tiktok.com/web/common' } });
    handler.loadingFailed({ requestId: 'sdk', errorText: 'net::ERR_TUNNEL_CONNECTION_FAILED' });
    expect(report).toHaveBeenCalledExactlyOnceWith({ host: 'mssdk-sg.tiktok.com', port: 443, scheme: 'https' });
  });

  it('重定向复用 requestId 时按最后目标上报，旧主机不会被误切', () => {
    const report = vi.fn<(target: ProxyTunnelTarget) => void>();
    const handler = createNetworkFailureHandler(report);
    handler.requestWillBeSent({ requestId: 'redirect', request: { url: 'https://primary-route.test/start' } });
    handler.requestWillBeSent({ requestId: 'redirect', request: { url: 'https://upload-cdn.test/final' } });
    handler.loadingFailed({ requestId: 'redirect', errorText: 'net::ERR_EMPTY_RESPONSE' });
    expect(report).toHaveBeenCalledExactlyOnceWith({ host: 'upload-cdn.test', port: 443, scheme: 'https' });
  });
});

describe('顶层导航安全重试', () => {
  const url = 'https://www.baidu.com/search?q=network#result';
  const mainDocument = (requestId: string, loaderId = `${requestId}-loader`) => ({
    requestId,
    frameId: 'main-frame',
    loaderId,
    type: 'Document',
    request: { url, method: 'GET' },
  });

  it('顶层无正文 GET 失败后只重试一次，收到响应后的新导航可再次恢复', () => {
    const report = vi.fn();
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(report, undefined, { mainFrameId: 'main-frame', retryNavigation });

    handler.requestWillBeSent(mainDocument('first'));
    handler.loadingFailed({ requestId: 'first', errorText: 'net::ERR_TIMED_OUT' });
    expect(retryNavigation).toHaveBeenCalledExactlyOnceWith({
      requestId: 'first', frameId: 'main-frame', url,
    });

    handler.requestWillBeSent(mainDocument('automatic-retry'));
    handler.loadingFailed({ requestId: 'automatic-retry', errorText: 'net::ERR_CONNECTION_RESET' });
    expect(retryNavigation).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(2);

    handler.requestWillBeSent(mainDocument('manual-before-response'));
    handler.loadingFailed({ requestId: 'manual-before-response', errorText: 'net::ERR_CONNECTION_CLOSED' });
    expect(retryNavigation).toHaveBeenCalledTimes(1);

    handler.requestWillBeSent(mainDocument('successful-navigation'));
    handler.responseReceived({ requestId: 'successful-navigation' });
    handler.loadingFinished({ requestId: 'successful-navigation' });
    handler.requestWillBeSent(mainDocument('manual-after-response'));
    handler.loadingFailed({ requestId: 'manual-after-response', errorText: 'net::ERR_CONNECTION_CLOSED' });
    expect(retryNavigation).toHaveBeenCalledTimes(2);
  });

  it('锁定链路的失败不进入自动切换统计，也不会自动重开导航', async () => {
    const report = vi.fn();
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(report, undefined, {
      mainFrameId: 'main-frame',
      retryNavigation,
      shouldHandleFailure: async () => false,
    });

    handler.requestWillBeSent(mainDocument('locked-primary'));
    handler.loadingFailed({ requestId: 'locked-primary', errorText: 'net::ERR_TIMED_OUT' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(report).not.toHaveBeenCalled();
    expect(retryNavigation).not.toHaveBeenCalled();
  });

  it('自动链路完成异步模式确认后仍按原逻辑上报和重试', async () => {
    const report = vi.fn();
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(report, undefined, {
      mainFrameId: 'main-frame',
      retryNavigation,
      shouldHandleFailure: async () => true,
    });

    handler.requestWillBeSent(mainDocument('auto-primary'));
    handler.loadingFailed({ requestId: 'auto-primary', errorText: 'net::ERR_TIMED_OUT' });
    await vi.waitFor(() => expect(retryNavigation).toHaveBeenCalledTimes(1));

    expect(report).toHaveBeenCalledExactlyOnceWith({
      host: 'www.baidu.com', port: 443, scheme: 'https',
    });
  });

  it('收到响应后不再重试，但仍上报网络错误供后续连接切路', () => {
    const report = vi.fn();
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(report, undefined, { mainFrameId: 'main-frame', retryNavigation });
    handler.requestWillBeSent(mainDocument('document'));
    handler.responseReceived({ requestId: 'document' });
    handler.loadingFailed({ requestId: 'document', errorText: 'net::ERR_CONNECTION_CLOSED' });
    expect(report).toHaveBeenCalledOnce();
    expect(retryNavigation).not.toHaveBeenCalled();
  });

  it('子资源、iframe、POST、带正文 GET、取消和已完成请求均不重试', () => {
    const report = vi.fn();
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(report, undefined, { mainFrameId: 'main-frame', retryNavigation });
    const cases = [
      { ...mainDocument('image'), type: 'Image' },
      { ...mainDocument('iframe'), frameId: 'child-frame' },
      { ...mainDocument('post'), request: { url, method: 'POST' } },
      { ...mainDocument('get-body-flag'), request: { url, method: 'GET', hasPostData: true } },
      { ...mainDocument('get-body'), request: { url, method: 'GET', postData: '' } },
      { ...mainDocument('other-frame'), frameId: undefined },
    ];
    for (const event of cases) {
      handler.requestWillBeSent(event);
      handler.loadingFailed({ requestId: event.requestId, errorText: 'net::ERR_CONNECTION_RESET' });
    }
    handler.requestWillBeSent(mainDocument('canceled'));
    handler.loadingFailed({ requestId: 'canceled', errorText: 'net::ERR_TIMED_OUT', canceled: true });
    handler.requestWillBeSent(mainDocument('finished'));
    handler.loadingFinished({ requestId: 'finished' });
    handler.loadingFailed({ requestId: 'finished', errorText: 'net::ERR_TIMED_OUT' });
    expect(retryNavigation).not.toHaveBeenCalled();
  });

  it('Chromium 原生重试与错误页产生的新 loaderId 均不会形成循环', () => {
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(vi.fn(), undefined, { mainFrameId: 'main-frame', retryNavigation });
    handler.requestWillBeSent(mainDocument('original-race'));
    handler.loadingFailed({ requestId: 'original-race', errorText: 'net::ERR_EMPTY_RESPONSE' });

    for (const id of ['native-retry', 'application-retry', 'error-page-retry']) {
      handler.requestWillBeSent(mainDocument(id));
      handler.loadingFailed({ requestId: id, errorText: 'net::ERR_EMPTY_RESPONSE' });
    }
    expect(retryNavigation).toHaveBeenCalledOnce();
  });

  it('重试调用异常后到达的导航事件也不能再次触发重试', () => {
    const retryNavigation = vi.fn().mockRejectedValue(new Error('CDP unavailable'));
    const handler = createNetworkFailureHandler(vi.fn(), undefined, { mainFrameId: 'main-frame', retryNavigation });
    handler.requestWillBeSent(mainDocument('failed-call'));
    handler.loadingFailed({ requestId: 'failed-call', errorText: 'net::ERR_EMPTY_RESPONSE' });
    handler.requestWillBeSent(mainDocument('late-retry-event'));
    handler.loadingFailed({ requestId: 'late-retry-event', errorText: 'net::ERR_EMPTY_RESPONSE' });
    expect(retryNavigation).toHaveBeenCalledOnce();
  });

  it('POST 重定向成 GET 后仍按原导航链禁止重试', () => {
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(vi.fn(), undefined, { mainFrameId: 'main-frame', retryNavigation });
    handler.requestWillBeSent({
      ...mainDocument('redirected-post', 'shared-loader'),
      request: { url: 'https://shop.test/pay', method: 'POST', hasPostData: true },
    });
    handler.requestWillBeSent({
      ...mainDocument('redirected-post', 'shared-loader'),
      request: { url: 'https://shop.test/result', method: 'GET' },
    });
    handler.loadingFailed({ requestId: 'redirected-post', errorText: 'net::ERR_CONNECTION_CLOSED' });
    expect(retryNavigation).not.toHaveBeenCalled();
  });

  it('自动重试发生重定向后仍属于同一重试链，不会循环', () => {
    const retryNavigation = vi.fn().mockResolvedValue(undefined);
    const handler = createNetworkFailureHandler(vi.fn(), undefined, { mainFrameId: 'main-frame', retryNavigation });
    handler.requestWillBeSent(mainDocument('original'));
    handler.loadingFailed({ requestId: 'original', errorText: 'net::ERR_EMPTY_RESPONSE' });
    handler.requestWillBeSent(mainDocument('retry', 'retry-loader'));
    handler.requestWillBeSent({
      ...mainDocument('retry', 'retry-loader'),
      request: { url: 'https://baidu.com/final', method: 'GET' },
    });
    handler.loadingFailed({ requestId: 'retry', errorText: 'net::ERR_CONNECTION_RESET' });
    expect(retryNavigation).toHaveBeenCalledOnce();
  });
});
