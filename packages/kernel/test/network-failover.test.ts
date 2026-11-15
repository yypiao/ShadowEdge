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
