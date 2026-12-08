/**
 * Tab 级网络路由契约。primary/backup 只选择链路，不改变“公网必须走代理”的边界。
 * proxy/direct 保留给未配置主备链路的旧内核与无代理环境。
 */
export const TAB_PROXY_MODES = ['auto', 'proxy', 'direct', 'primary', 'backup'] as const;
export type TabProxyMode = (typeof TAB_PROXY_MODES)[number];
export const TAB_PROXY_CHAIN_MODES = ['auto', 'primary', 'backup'] as const;
export type TabProxyChainMode = (typeof TAB_PROXY_CHAIN_MODES)[number];
export type TabNetworkRoute = 'proxy' | 'direct';

interface ShadowEdgeNetworkPolicyBase {
  /** 可匹配自身及其子域名的 ASCII 域名，不包含 scheme、端口或路径。 */
  platformDomains: string[];
}

/** v1 仅包含平台域名，供无代理环境和旧内核继续使用。 */
export type ShadowEdgeNetworkPolicy = ShadowEdgeNetworkPolicyBase & ({
  version: 1;
  proxyRequired?: false;
} | {
  /** v2 的 true 让旧内核识别失败并在 auto 模式闭合到代理。 */
  version: 2;
  /** 环境已配置代理时禁止公网直连，包括用户显式选择 direct。 */
  proxyRequired: boolean;
});

export interface TabNetworkRouting {
  mode: TabProxyMode;
  route: TabNetworkRoute;
  platformTab: boolean;
  tabId: number;
  controlVisible: boolean;
}

/**
 * 首期内置跨境平台资源域名。平台 Tab 的全部子资源均走代理，因此这里无需
 * 穷举其临时上传域名；此列表同时用于普通 Tab 命中平台资源时的定向代理。
 */
export const DEFAULT_PLATFORM_DOMAINS: readonly string[] = [
  // TikTok / TikTok Shop
  'tiktok.com', 'tiktokv.com', 'tiktokcdn.com', 'tiktokcdn-us.com',
  'tiktokd.org', 'tiktokd.net', 'tiktokw.us', 'tiktokshop.com',
  'tiktokshopglobalselling.com', 'tiktokglobalshop.com', 'musical.ly',
  'muscdn.com', 'ibyteimg.com', 'ibytedtos.com', 'byteoversea.com',
  'snssdk.com', 'amemv.com', 'ttoversea.net', 'ttwstatic.com',
  'ttlivecdn.com', 'ttupload.com',
  // Amazon
  'amazon.com', 'amazon.ca', 'amazon.co.uk', 'amazon.de', 'amazon.fr',
  'amazon.it', 'amazon.es', 'amazon.nl', 'amazon.se', 'amazon.pl',
  'amazon.com.be', 'amazon.ie', 'amazon.co.jp', 'amazon.in', 'amazon.ae',
  'amazon.sa', 'amazon.eg', 'amazon.com.tr', 'amazon.com.au', 'amazon.com.br',
  'amazon.com.mx', 'amazon.sg', 'images-amazon.com', 'ssl-images-amazon.com',
  'media-amazon.com', 'amazonvideo.com', 'primevideo.com', 'amazonaws.com',
  'amazontrust.com', 'a2z.com',
  // Shopee
  'shopee.com', 'shopee.sg', 'shopee.com.my', 'shopee.ph', 'shopee.tw',
  'shopee.co.id', 'shopee.co.th', 'shopee.vn', 'shopee.com.br',
  'shopee.com.mx', 'shopee.com.co', 'shopee.cl', 'shopee.ar', 'shopee.pl',
  'shopee.es', 'shopee.kr', 'shopeemobile.com', 'shopeesz.com', 'shopee.io',
  // 其他常见跨境平台；平台 Tab 内请求不依赖此列表。
  'aliexpress.com', 'alibaba.com', 'alicdn.com', 'ebay.com', 'ebayimg.com',
  'ebaystatic.com', 'walmart.com', 'walmartimages.com', 'etsy.com',
  'etsystatic.com', 'shopify.com', 'myshopify.com', 'shopifycdn.com',
  'lazada.com', 'lazada.sg', 'lazada.com.my', 'lazada.co.id', 'lazada.co.th',
  'lazada.vn', 'lazada.com.ph', 'lazada-cdn.com', 'temu.com', 'kwcdn.com',
];

export const DEFAULT_NETWORK_POLICY: ShadowEdgeNetworkPolicy = {
  version: 1,
  platformDomains: [...DEFAULT_PLATFORM_DOMAINS],
};

export function networkPolicyForProxyRequired(proxyRequired: boolean): ShadowEdgeNetworkPolicy {
  return proxyRequired
    ? { ...DEFAULT_NETWORK_POLICY, version: 2, proxyRequired: true }
    : DEFAULT_NETWORK_POLICY;
}

export function isTabProxyMode(value: string): value is TabProxyMode {
  return (TAB_PROXY_MODES as readonly string[]).includes(value);
}

export function isTabProxyChainMode(value: string): value is TabProxyChainMode {
  return (TAB_PROXY_CHAIN_MODES as readonly string[]).includes(value);
}

/** direct 不属于主备链选择；旧的显式 proxy 与 auto 使用自动主备决策。 */
export function tabProxyChainMode(mode: TabProxyMode): TabProxyChainMode | undefined {
  if (mode === 'primary' || mode === 'backup') return mode;
  return mode === 'direct' ? undefined : 'auto';
}

/** direct 是唯一可能绕过环境代理的用户模式；代理配置存在时必须拒绝。 */
export function isTabProxyModeAllowed(mode: TabProxyMode, proxyRequired: boolean): boolean {
  return mode !== 'direct' || !proxyRequired;
}

export function normalizeNetworkHostname(value: string): string | undefined {
  const hostname = value.trim().toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname.length > 253 || hostname.includes('/') || hostname.includes('@')) {
    return undefined;
  }
  const unwrapped = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  return /^[a-z0-9._:-]+$/.test(unwrapped) ? unwrapped : undefined;
}

/** 仅匹配域名本身或以点号分隔的子域名，拒绝 evil-tiktok.com 等伪后缀。 */
export function hostnameMatchesDomain(hostname: string, domain: string): boolean {
  const host = normalizeNetworkHostname(hostname);
  const suffix = normalizeNetworkHostname(domain);
  return Boolean(host && suffix && (host === suffix || host.endsWith(`.${suffix}`)));
}

export function isPlatformHostname(
  hostname: string,
  policy: ShadowEdgeNetworkPolicy = DEFAULT_NETWORK_POLICY,
): boolean {
  return policy.platformDomains.some((domain) => hostnameMatchesDomain(hostname, domain));
}

export function hostnameFromUrl(value: string): string | undefined {
  try {
    return normalizeNetworkHostname(new URL(value).hostname);
  } catch {
    return undefined;
  }
}

export function isPlatformUrl(
  value: string,
  policy: ShadowEdgeNetworkPolicy = DEFAULT_NETWORK_POLICY,
): boolean {
  const hostname = hostnameFromUrl(value);
  return hostname ? isPlatformHostname(hostname, policy) : false;
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const numbers = parts.map(Number);
  if (numbers.some((part) => part > 255)) return false;
  const [a = 0, b = 0] = numbers;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** 本地中继与内网目标在所有模式下都直连，避免 relay 自连和内网流量外发。 */
export function isLocalOrPrivateHostname(hostname: string): boolean {
  const host = normalizeNetworkHostname(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (['.local', '.internal', '.intranet', '.lan', '.home', '.home.arpa']
    .some((suffix) => host.endsWith(suffix))) return true;
  if (isPrivateIpv4(host)) return true;
  const ipv6 = host.toLowerCase();
  return ipv6 === '::1' || ipv6 === '::' || ipv6.startsWith('fe8')
    || ipv6.startsWith('fe9') || ipv6.startsWith('fea') || ipv6.startsWith('feb')
    || ipv6.startsWith('fc') || ipv6.startsWith('fd') || ipv6.startsWith('ff');
}

export interface ResolveTabNetworkRouteInput {
  mode: TabProxyMode;
  /** 当前顶层页面是否属于平台站；平台 Tab 的第三方上传/API 也走代理。 */
  platformTab: boolean;
  requestUrl: string;
  policy?: ShadowEdgeNetworkPolicy;
  /** 环境配置了代理时，公网目标不得因 auto/direct 或策略缺省而直连。 */
  proxyRequired?: boolean;
}

export function resolveTabNetworkRoute(input: ResolveTabNetworkRouteInput): TabNetworkRoute {
  const hostname = hostnameFromUrl(input.requestUrl);
  if (hostname && isLocalOrPrivateHostname(hostname)) return 'direct';
  if (input.proxyRequired) return 'proxy';
  if (input.mode === 'direct') return 'direct';
  if (input.mode === 'proxy' || input.mode === 'primary' || input.mode === 'backup'
      || input.platformTab) return 'proxy';
  return hostname && isPlatformHostname(hostname, input.policy) ? 'proxy' : 'direct';
}

/** base64-JSON 启动开关；域名契约限定 ASCII，因而无需 Node Buffer。 */
export function encodeShadowEdgeNetworkPolicy(
  policy: ShadowEdgeNetworkPolicy = DEFAULT_NETWORK_POLICY,
): string {
  if ((policy.version !== 1 && policy.version !== 2)
      || (policy.version === 2 && typeof policy.proxyRequired !== 'boolean')
      || policy.platformDomains.length === 0) {
    throw new Error('Invalid ShadowEdge network policy');
  }
  for (const domain of policy.platformDomains) {
    const normalized = normalizeNetworkHostname(domain);
    if (!normalized || normalized !== domain || normalized.includes(':')) {
      throw new Error(`Invalid ShadowEdge platform domain: ${domain}`);
    }
  }
  return btoa(JSON.stringify({
    version: policy.version,
    ...(policy.version === 2 ? { proxyRequired: policy.proxyRequired } : {}),
    platformDomains: [...new Set(policy.platformDomains)],
  }));
}
