import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NETWORK_POLICY,
  encodeShadowEdgeNetworkPolicy,
  hostnameMatchesDomain,
  isPlatformHostname,
  isPlatformUrl,
  isTabProxyModeAllowed,
  networkPolicyForProxyRequired,
  resolveTabNetworkRoute,
} from '../src/network-policy.js';

describe('Tab 网络路由策略', () => {
  it('域名匹配包含子域名但拒绝伪后缀、端口和 URL 注入', () => {
    expect(hostnameMatchesDomain('seller.tiktok.com', 'tiktok.com')).toBe(true);
    expect(hostnameMatchesDomain('SELLER.TIKTOK.COM.', 'tiktok.com')).toBe(true);
    expect(hostnameMatchesDomain('evil-tiktok.com', 'tiktok.com')).toBe(false);
    expect(hostnameMatchesDomain('tiktok.com.evil.test', 'tiktok.com')).toBe(false);
    expect(hostnameMatchesDomain('tiktok.com@evil.test', 'tiktok.com')).toBe(false);
    expect(isPlatformUrl('https://api16-normal-no1a.tiktokshopglobalselling.com/upload')).toBe(true);
    expect(isPlatformUrl('https://www.tiktok.com.evil.test/')).toBe(false);
  });

  it('自动模式下平台 Tab 的第三方上传和 API 全部走代理', () => {
    expect(resolveTabNetworkRoute({
      mode: 'auto', platformTab: true,
      requestUrl: 'https://third-party-upload.example/video.mp4',
    })).toBe('proxy');
    expect(resolveTabNetworkRoute({
      mode: 'auto', platformTab: true,
      requestUrl: 'wss:// realtime.example/socket'.replace(' ', ''),
    })).toBe('proxy');
  });

  it('自动模式下普通 Tab 默认直连，平台资源例外走代理', () => {
    expect(resolveTabNetworkRoute({
      mode: 'auto', platformTab: false, requestUrl: 'https://example.com/article',
    })).toBe('direct');
    expect(resolveTabNetworkRoute({
      mode: 'auto', platformTab: false, requestUrl: 'https://www.tiktok.com/api/item',
    })).toBe('proxy');
    expect(resolveTabNetworkRoute({
      mode: 'auto', platformTab: false, requestUrl: 'https://m.media-amazon.com/image.jpg',
    })).toBe('proxy');
  });

  it('强制模式覆盖页面分类，但环回与内网始终直连', () => {
    expect(resolveTabNetworkRoute({
      mode: 'direct', platformTab: true, requestUrl: 'https://www.tiktok.com/',
    })).toBe('direct');
    expect(resolveTabNetworkRoute({
      mode: 'proxy', platformTab: false, requestUrl: 'https://example.com/',
    })).toBe('proxy');
    for (const url of [
      'http://127.0.0.1:8080/health', 'http://localhost:9222/json',
      'http://192.168.1.20/admin', 'http://10.0.0.2/', 'http://[::1]:8080/',
      'https://service.internal/health',
    ]) {
      expect(resolveTabNetworkRoute({ mode: 'proxy', platformTab: true, requestUrl: url })).toBe('direct');
    }
  });

  it('配置代理后 auto、direct 和未知主机都不能绕过公网代理', () => {
    expect(isTabProxyModeAllowed('auto', true)).toBe(true);
    expect(isTabProxyModeAllowed('proxy', true)).toBe(true);
    expect(isTabProxyModeAllowed('direct', true)).toBe(false);
    expect(isTabProxyModeAllowed('direct', false)).toBe(true);
    for (const mode of ['auto', 'proxy', 'direct'] as const) {
      expect(resolveTabNetworkRoute({
        mode, platformTab: false, requestUrl: 'https://www.baidu.com/s?wd=test',
        proxyRequired: true,
      })).toBe('proxy');
      expect(resolveTabNetworkRoute({
        mode, platformTab: true, requestUrl: 'https://third-party.example/upload',
        proxyRequired: true,
      })).toBe('proxy');
    }
    expect(resolveTabNetworkRoute({
      mode: 'direct', platformTab: false, requestUrl: 'not-a-public-url',
      proxyRequired: true,
    })).toBe('proxy');
    expect(resolveTabNetworkRoute({
      mode: 'direct', platformTab: false, requestUrl: 'http://127.0.0.1:9222/json',
      proxyRequired: true,
    })).toBe('direct');
  });

  it('启动策略序列化稳定、去重且拒绝非规范域名', () => {
    expect(JSON.parse(atob(encodeShadowEdgeNetworkPolicy(
      networkPolicyForProxyRequired(false),
    )))).toEqual({
      version: 1, platformDomains: DEFAULT_NETWORK_POLICY.platformDomains,
    });
    expect(JSON.parse(atob(encodeShadowEdgeNetworkPolicy(
      networkPolicyForProxyRequired(true),
    )))).toMatchObject({ version: 2, proxyRequired: true });
    const encoded = encodeShadowEdgeNetworkPolicy({
      version: 2, proxyRequired: true,
      platformDomains: ['tiktok.com', 'amazon.com', 'tiktok.com'],
    });
    expect(JSON.parse(atob(encoded))).toEqual({
      version: 2, proxyRequired: true,
      platformDomains: ['tiktok.com', 'amazon.com'],
    });
    expect(() => encodeShadowEdgeNetworkPolicy({
      version: 2, proxyRequired: false, platformDomains: ['https://tiktok.com'],
    })).toThrow('Invalid ShadowEdge platform domain');
    expect(DEFAULT_NETWORK_POLICY.platformDomains.length).toBeGreaterThan(50);
    expect(isPlatformHostname('seller.shopee.sg')).toBe(true);
  });
});
