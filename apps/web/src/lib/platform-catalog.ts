export interface PlatformSiteOption {
  id: string;
  label: string;
  timezone: string;
  languages: string[];
  loginUrl?: string;
}

export interface PlatformCategoryOption {
  id: string;
  label: string;
  sites: readonly PlatformSiteOption[];
}

export const PLATFORM_CATALOG: readonly PlatformCategoryOption[] = [
  {
    id: 'amazon',
    label: '亚马逊',
    sites: [
      { id: 'global', label: '全球跨境', timezone: 'America/Los_Angeles', languages: ['en-US', 'en'], loginUrl: 'https://sellercentral.amazon.com/' },
      { id: 'us', label: '美国', timezone: 'America/Los_Angeles', languages: ['en-US', 'en'], loginUrl: 'https://sellercentral.amazon.com/' },
      { id: 'ca', label: '加拿大', timezone: 'America/Toronto', languages: ['en-CA', 'en-US', 'en'], loginUrl: 'https://sellercentral.amazon.ca/' },
      { id: 'uk', label: '英国', timezone: 'Europe/London', languages: ['en-GB', 'en-US', 'en'], loginUrl: 'https://sellercentral.amazon.co.uk/' },
      { id: 'de', label: '德国', timezone: 'Europe/Berlin', languages: ['de-DE', 'de', 'en-US'], loginUrl: 'https://sellercentral.amazon.de/' },
      { id: 'jp', label: '日本', timezone: 'Asia/Tokyo', languages: ['ja-JP', 'ja'], loginUrl: 'https://sellercentral.amazon.co.jp/' },
      { id: 'fr', label: '法国', timezone: 'Europe/Paris', languages: ['fr-FR', 'fr', 'en-US'], loginUrl: 'https://sellercentral.amazon.fr/' },
      { id: 'au', label: '澳大利亚', timezone: 'Australia/Sydney', languages: ['en-AU', 'en'], loginUrl: 'https://sellercentral.amazon.com.au/' },
    ],
  },
  {
    id: 'tiktok',
    label: 'TikTok Shop',
    sites: [
      { id: 'global', label: '全球跨境', timezone: 'Europe/London', languages: ['en-GB', 'en-US', 'en'], loginUrl: 'https://seller.tiktokglobalshop.com/' },
      { id: 'us', label: '美国（本土）', timezone: 'America/Los_Angeles', languages: ['en-US', 'en'], loginUrl: 'https://seller-us.tiktok.com/' },
      { id: 'uk', label: '英国（本土）', timezone: 'Europe/London', languages: ['en-GB', 'en-US', 'en'], loginUrl: 'https://seller-uk.tiktok.com/' },
      { id: 'ph', label: '菲律宾（本土）', timezone: 'Asia/Manila', languages: ['en-PH', 'en-US', 'en'], loginUrl: 'https://seller-ph.tiktok.com/' },
      { id: 'id', label: '印尼（本土）', timezone: 'Asia/Jakarta', languages: ['id-ID', 'en-US'], loginUrl: 'https://seller-id.tiktok.com/' },
      { id: 'my', label: '马来西亚（本土）', timezone: 'Asia/Kuala_Lumpur', languages: ['ms-MY', 'en-MY', 'en'], loginUrl: 'https://seller-my.tiktok.com/' },
      { id: 'th', label: '泰国（本土）', timezone: 'Asia/Bangkok', languages: ['th-TH', 'en-US'], loginUrl: 'https://seller-th.tiktok.com/' },
      { id: 'vn', label: '越南（本土）', timezone: 'Asia/Ho_Chi_Minh', languages: ['vi-VN', 'en-US'], loginUrl: 'https://seller-vn.tiktok.com/' },
      { id: 'sg', label: '新加坡（本土）', timezone: 'Asia/Singapore', languages: ['en-SG', 'en-US'], loginUrl: 'https://seller-sg.tiktok.com/' },
    ],
  },
  {
    id: 'temu',
    label: 'Temu',
    sites: [
      { id: 'global', label: '全球跨境', timezone: 'America/Los_Angeles', languages: ['en-US', 'en'], loginUrl: 'https://seller.kuajingmaihuo.com/' },
      { id: 'us', label: '美国（本土）', timezone: 'America/Los_Angeles', languages: ['en-US', 'en'], loginUrl: 'https://seller.temu.com/' },
      { id: 'eu', label: '欧洲', timezone: 'Europe/Berlin', languages: ['en-GB', 'de-DE'], loginUrl: 'https://seller.temu.com/' },
    ],
  },
  {
    id: 'shopee',
    label: 'Shopee',
    sites: [
      { id: 'global', label: '跨境卖家', timezone: 'Asia/Singapore', languages: ['en-SG', 'en-US'], loginUrl: 'https://seller.shopee.cn/' },
      { id: 'sg', label: '新加坡', timezone: 'Asia/Singapore', languages: ['en-SG', 'en-US'], loginUrl: 'https://seller.shopee.sg/' },
      { id: 'my', label: '马来西亚', timezone: 'Asia/Kuala_Lumpur', languages: ['ms-MY', 'en-MY'], loginUrl: 'https://seller.shopee.com.my/' },
      { id: 'th', label: '泰国', timezone: 'Asia/Bangkok', languages: ['th-TH', 'en-US'], loginUrl: 'https://seller.shopee.co.th/' },
      { id: 'vn', label: '越南', timezone: 'Asia/Ho_Chi_Minh', languages: ['vi-VN', 'en-US'], loginUrl: 'https://banhang.shopee.vn/' },
      { id: 'ph', label: '菲律宾', timezone: 'Asia/Manila', languages: ['en-PH', 'en-US'], loginUrl: 'https://seller.shopee.ph/' },
      { id: 'br', label: '巴西', timezone: 'America/Sao_Paulo', languages: ['pt-BR', 'en-US'], loginUrl: 'https://seller.shopee.com.br/' },
    ],
  },
  {
    id: 'lazada',
    label: 'Lazada',
    sites: [
      { id: 'global', label: '跨境卖家', timezone: 'Asia/Singapore', languages: ['en-SG', 'en-US'], loginUrl: 'https://sellercenter.lazada.com/' },
      { id: 'my', label: '马来西亚', timezone: 'Asia/Kuala_Lumpur', languages: ['ms-MY', 'en-MY'], loginUrl: 'https://sellercenter.lazada.com.my/' },
      { id: 'sg', label: '新加坡', timezone: 'Asia/Singapore', languages: ['en-SG', 'en-US'], loginUrl: 'https://sellercenter.lazada.sg/' },
      { id: 'th', label: '泰国', timezone: 'Asia/Bangkok', languages: ['th-TH', 'en-US'], loginUrl: 'https://sellercenter.lazada.co.th/' },
    ],
  },
  {
    id: 'ebay',
    label: 'eBay',
    sites: [
      { id: 'us', label: '美国', timezone: 'America/Los_Angeles', languages: ['en-US', 'en'], loginUrl: 'https://www.ebay.com/sh/ovw' },
      { id: 'uk', label: '英国', timezone: 'Europe/London', languages: ['en-GB', 'en'], loginUrl: 'https://www.ebay.co.uk/sh/ovw' },
      { id: 'de', label: '德国', timezone: 'Europe/Berlin', languages: ['de-DE', 'de'], loginUrl: 'https://www.ebay.de/sh/ovw' },
      { id: 'au', label: '澳大利亚', timezone: 'Australia/Sydney', languages: ['en-AU', 'en'], loginUrl: 'https://www.ebay.com.au/sh/ovw' },
    ],
  },
  {
    id: 'shopify',
    label: 'Shopify',
    sites: [
      { id: 'global', label: '独立站', timezone: 'America/New_York', languages: ['en-US', 'en'], loginUrl: 'https://admin.shopify.com/' },
    ],
  },
  {
    id: 'custom',
    label: '通用跨境站点',
    sites: [
      { id: 'global', label: '自定义站点', timezone: 'Europe/London', languages: ['en-GB', 'en-US', 'en'] },
    ],
  },
];

export function resolvePlatformSite(
  platformId: string,
  siteId?: string,
): { platform: PlatformCategoryOption; site: PlatformSiteOption } {
  const platform =
    PLATFORM_CATALOG.find((p) => p.id === platformId) ?? PLATFORM_CATALOG[1]!;
  const site =
    (siteId ? platform.sites.find((s) => s.id === siteId) : undefined) ?? platform.sites[0]!;
  return { platform, site };
}

export function formatPlatformSiteLabel(platformId: string, siteId?: string): string {
  const { platform, site } = resolvePlatformSite(platformId, siteId);
  return `${platform.label} / ${site.label}`;
}
