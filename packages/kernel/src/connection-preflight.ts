import type { BrowserProfile, ProxyTunnelTarget } from '@shadowedge/core';
import type { FailoverRelayHandle } from '@shadowedge/proxy';

export const TIKTOK_CONNECTION_PREFLIGHT_VERSION = '2026-11-11.1';

interface SafeTarget extends ProxyTunnelTarget {
  path: string;
}

// 内置、版本化的连接能力适配，不向用户暴露域名规则，也不携带账号、签名参数或视频内容。
const TIKTOK_SAFE_TARGETS: readonly SafeTarget[] = [
  { host: 'open-ttp2.tiktokv.eu', port: 443, scheme: 'https', path: '/ApplyUploadInner' },
  { host: 'mssdk-sg.tiktok.com', port: 443, scheme: 'https', path: '/web/common' },
  { host: 'mcs-va-useast2a.tiktokv.com', port: 443, scheme: 'https', path: '/' },
];

export function connectionPreflightTargets(profile: BrowserProfile): readonly SafeTarget[] {
  return profile.platformTag === 'tiktok' ? TIKTOK_SAFE_TARGETS : [];
}

export async function runConnectionPreflight(
  profile: BrowserProfile,
  relay: FailoverRelayHandle,
): Promise<void> {
  // 单个主机失败不阻断其他主机或浏览器启动；真实请求仍有 CDP 失败切换兜底。
  await Promise.allSettled(connectionPreflightTargets(profile).map(async (target) => {
    const { path, ...tunnelTarget } = target;
    await relay.preflightTarget(tunnelTarget, path);
  }));
}
