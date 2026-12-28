import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  parseEnvSystemProxy,
  parseMacOsScutilProxy,
  parseWindowsRegistryProxy,
  probeTcpPort,
} from '../src/system-proxy.js';

describe('system-proxy detection', () => {
  it('parses macOS scutil --proxy HTTP/HTTPS/SOCKS output', () => {
    const scutilOut = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}`;
    expect(parseMacOsScutilProxy(scutilOut)).toEqual({
      protocol: 'http',
      host: '127.0.0.1',
      port: 7897,
      source: 'macos-scutil',
    });

    const socksOnly = `
<dictionary> {
  HTTPEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}`;
    expect(parseMacOsScutilProxy(socksOnly)).toEqual({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      source: 'macos-scutil',
    });

    expect(parseMacOsScutilProxy('<dictionary> { HTTPEnable : 0 }')).toBeUndefined();
  });

  it('parses Windows registry ProxyEnable/ProxyServer', () => {
    const regOut = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
`;
    expect(parseWindowsRegistryProxy(regOut)).toEqual({
      protocol: 'http',
      host: '127.0.0.1',
      port: 7890,
      source: 'windows-registry',
    });

    const disabledOut = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`;
    expect(parseWindowsRegistryProxy(disabledOut)).toBeUndefined();
  });

  it('parses environment proxy variables', () => {
    expect(parseEnvSystemProxy({ HTTPS_PROXY: 'http://127.0.0.1:7897' })).toEqual({
      protocol: 'http',
      host: '127.0.0.1',
      port: 7897,
      source: 'env',
    });
    expect(parseEnvSystemProxy({ ALL_PROXY: 'socks5://127.0.0.1:10808' })).toEqual({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 10808,
      source: 'env',
    });
  });

  it('probes local TCP reachability accurately', async () => {
    const srv = createServer();
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const ok = await probeTcpPort('127.0.0.1', port, 1000);
      expect(ok.reachable).toBe(true);
      expect(ok.latencyMs).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    const closed = await probeTcpPort('127.0.0.1', port, 1000);
    expect(closed.reachable).toBe(false);
    expect(closed.error).toBeTruthy();
  });
});
