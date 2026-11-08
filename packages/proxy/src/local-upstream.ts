import { spawnSync } from 'node:child_process';
import { ShadowEdgeError } from '@shadowedge/core';
import type { UpstreamHop } from './tunnel.js';

function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) || /^::ffff:127(?:\.\d{1,3}){3}$/.test(host);
}

export interface LocalUpstreamOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** 测试注入 scutil 输出，避免读取开发机系统代理。 */
  macosProxyOutput?: string;
}

function fromUrl(raw: string): UpstreamHop | undefined {
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'http:' && url.protocol !== 'socks5:') || !isLoopbackHost(url.hostname)) {
      return undefined;
    }
    const port = Number(url.port || (url.protocol === 'http:' ? 80 : 1080));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return {
      protocol: url.protocol === 'http:' ? 'http' : 'socks5',
      host: url.hostname,
      port,
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
    };
  } catch {
    return undefined;
  }
}

function macosSystemUpstream(output: string): UpstreamHop | undefined {
  const value = (key: string): string | undefined =>
    output.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'm'))?.[1];
  const enabled = (key: string): boolean => value(key) === '1';
  const port = (key: string): number | undefined => {
    const parsed = Number(value(key));
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
  };
  const httpHost = value('HTTPProxy');
  const httpPort = port('HTTPPort');
  if (enabled('HTTPEnable') && httpHost && httpPort && isLoopbackHost(httpHost)) {
    return { protocol: 'http', host: httpHost, port: httpPort };
  }
  const socksHost = value('SOCKSProxy');
  const socksPort = port('SOCKSPort');
  if (enabled('SOCKSEnable') && socksHost && socksPort && isLoopbackHost(socksHost)) {
    return { protocol: 'socks5', host: socksHost, port: socksPort };
  }
  return undefined;
}

/** 用户不配置中转：测试注入 → 系统回环代理 → 项目约定的本地默认端口。 */
export function resolveLocalUpstream(options: LocalUpstreamOptions = {}): UpstreamHop {
  const env = options.env ?? process.env;
  if (env.SHADOWEDGE_LOCAL_UPSTREAM) {
    const injected = fromUrl(env.SHADOWEDGE_LOCAL_UPSTREAM);
    if (!injected) {
      throw new ShadowEdgeError('E_PROXY_INVALID', 'SHADOWEDGE_LOCAL_UPSTREAM 必须是回环 HTTP/SOCKS5 URL');
    }
    return injected;
  }
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') {
    const output = options.macosProxyOutput ?? spawnSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
    }).stdout;
    const system = output ? macosSystemUpstream(output) : undefined;
    if (system) return system;
  }
  return { protocol: 'http', host: '127.0.0.1', port: 7897 };
}
