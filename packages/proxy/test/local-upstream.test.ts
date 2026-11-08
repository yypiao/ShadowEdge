import { describe, expect, it } from 'vitest';
import { resolveLocalUpstream } from '../src/local-upstream.js';

describe('系统默认本地中转', () => {
  it('开发注入只接受回环 HTTP/SOCKS5', () => {
    expect(resolveLocalUpstream({ env: { SHADOWEDGE_LOCAL_UPSTREAM: 'socks5://u:p@127.0.0.1:1080' } }))
      .toEqual({ protocol: 'socks5', host: '127.0.0.1', port: 1080, username: 'u', password: 'p' });
    expect(() => resolveLocalUpstream({ env: { SHADOWEDGE_LOCAL_UPSTREAM: 'http://8.8.8.8:8080' } }))
      .toThrow('回环');
  });

  it('只采用系统回环代理，公网系统代理不会冒充本地中转', () => {
    const loopback = resolveLocalUpstream({ env: {}, platform: 'darwin', macosProxyOutput: `
      HTTPEnable : 1
      HTTPProxy : 127.0.0.1
      HTTPPort : 8888
    ` });
    expect(loopback).toEqual({ protocol: 'http', host: '127.0.0.1', port: 8888 });
    const fallback = resolveLocalUpstream({ env: {}, platform: 'darwin', macosProxyOutput: `
      HTTPEnable : 1
      HTTPProxy : 8.8.8.8
      HTTPPort : 8888
    ` });
    expect(fallback).toEqual({ protocol: 'http', host: '127.0.0.1', port: 7897 });
  });
});
