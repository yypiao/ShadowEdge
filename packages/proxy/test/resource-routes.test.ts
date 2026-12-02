import { describe, expect, it } from 'vitest';
import { normalizeProxyTarget } from '../src/resource-routes.js';

describe('代理分流目标规范化', () => {
  it('按可注册域名和端口合并子域名与 scheme', () => {
    const www = normalizeProxyTarget({ host: 'WWW.Example.COM.', port: 443, scheme: 'https' });
    const api = normalizeProxyTarget({ host: 'api.example.com', port: 443, scheme: 'http' });
    expect(www).toMatchObject({ key: 'example.com:443', host: 'www.example.com', domain: 'example.com' });
    expect(api.key).toBe(www.key);
    expect(normalizeProxyTarget({ host: 'example.com', port: 444, scheme: 'https' }).key).toBe('example.com:444');
  });

  it('遵循公共后缀并保留 IP 和 localhost', () => {
    expect(normalizeProxyTarget({ host: 'shop.example.co.uk', scheme: 'https' }).key).toBe('example.co.uk:443');
    expect(normalizeProxyTarget({ host: '127.0.0.1', scheme: 'http' }).key).toBe('127.0.0.1:80');
    expect(normalizeProxyTarget({ host: '[2001:DB8::1]', scheme: 'https' }).key).toBe('[2001:db8::1]:443');
    expect(normalizeProxyTarget({ host: 'localhost', scheme: 'http' }).key).toBe('localhost:80');
    expect(normalizeProxyTarget({ host: 'www.video.test', scheme: 'https' }).key).toBe('video.test:443');
  });
});
