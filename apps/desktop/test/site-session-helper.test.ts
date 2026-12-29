import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext } from 'patchright';
import {
  clearContextSiteData,
  domainMatchesCookieHost,
  isOriginAllowedForCredential,
  openProfileUrl,
  pruneStorageStateForSite,
  registrableDomain,
} from '../src/main/services/site-session-helper.js';

describe('site-session-helper', () => {
  it('正确匹配站点域名与同主域登录页，并拒绝跨站域名', () => {
    expect(domainMatchesCookieHost('.tiktokshopglobalselling.com', 'tiktokshopglobalselling.com')).toBe(true);
    expect(domainMatchesCookieHost('seller.eu.tiktokshopglobalselling.com', 'tiktokshopglobalselling.com')).toBe(true);
    expect(domainMatchesCookieHost('evil-tiktokshopglobalselling.com', 'tiktokshopglobalselling.com')).toBe(false);

    expect(registrableDomain('seller.eu.tiktokshopglobalselling.com')).toBe('tiktokshopglobalselling.com');
    expect(registrableDomain('shop.example.co.uk')).toBe('example.co.uk');

    // 同主域跨子域登录页允许自动填充
    expect(
      isOriginAllowedForCredential(
        'https://seller.tiktokshopglobalselling.com',
        'https://seller.eu.tiktokshopglobalselling.com',
      ),
    ).toBe(true);

    // 占位 Origin 仅在显式指定 targetOrigin 或 allowedDomains 时允许
    expect(
      isOriginAllowedForCredential(
        'https://seller.tiktokshopglobalselling.com',
        'https://tiktok.platform.local',
      ),
    ).toBe(false);
    expect(
      isOriginAllowedForCredential(
        'https://seller.tiktokshopglobalselling.com',
        'https://tiktok.platform.local',
        { targetOrigin: 'https://seller.tiktokshopglobalselling.com' },
      ),
    ).toBe(true);

    // 第三方钓鱼域名始终拒绝
    expect(
      isOriginAllowedForCredential(
        'https://evil.example.com',
        'https://seller.eu.tiktokshopglobalselling.com',
      ),
    ).toBe(false);
  });

  it('pruneStorageStateForSite 只清理指定域名的 Cookie 与 Origin 存储，保留其他网站数据', () => {
    const pruned = pruneStorageStateForSite(
      {
        cookies: [
          {
            name: 'sessionid',
            value: 'expired',
            domain: '.tiktokshopglobalselling.com',
            path: '/',
            expires: 1,
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'other',
            value: 'keep',
            domain: '.google.com',
            path: '/',
            expires: 9999999999,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
        ],
        origins: [
          { origin: 'https://seller.eu.tiktokshopglobalselling.com', localStorage: [{ name: 'a', value: '1' }] },
          { origin: 'https://google.com', localStorage: [{ name: 'b', value: '2' }] },
        ],
        sessionStorage: [
          { url: 'https://seller.eu.tiktokshopglobalselling.com/content-hub', origin: 'https://seller.eu.tiktokshopglobalselling.com', items: [{ name: 's', value: '1' }] },
          { url: 'https://google.com/', origin: 'https://google.com', items: [{ name: 'g', value: '2' }] },
        ],
      },
      ['tiktokshopglobalselling.com'],
      ['https://seller.eu.tiktokshopglobalselling.com'],
      ['cookies', 'storage', 'serviceWorkers'],
    );

    expect(pruned?.cookies).toHaveLength(1);
    expect(pruned?.cookies[0]?.domain).toBe('.google.com');
    expect(pruned?.origins).toHaveLength(1);
    expect(pruned?.origins[0]?.origin).toBe('https://google.com');
    expect(pruned?.sessionStorage).toHaveLength(1);
    expect(pruned?.sessionStorage?.[0]?.origin).toBe('https://google.com');
  });

  it('clearContextSiteData 按域清 Cookie、调用 CDP 清 Origin 存储并清当前标签页内存存储', async () => {
    const clearCookies = vi.fn().mockResolvedValue(undefined);
    const cdpSend = vi.fn().mockResolvedValue(undefined);
    const cdpDetach = vi.fn().mockResolvedValue(undefined);
    const evaluate = vi.fn().mockResolvedValue(undefined);
    const fakePage = {
      url: () => 'https://seller.eu.tiktokshopglobalselling.com/account/login',
      evaluate,
    };
    const fakeContext = {
      cookies: vi.fn().mockResolvedValue([
        { domain: '.tiktokshopglobalselling.com', name: 'sid_guard' },
        { domain: 'seller.eu.tiktokshopglobalselling.com', name: 'user_oec_info' },
        { domain: '.google.com', name: 'NID' },
      ]),
      clearCookies,
      pages: () => [fakePage],
      newPage: vi.fn(),
      newCDPSession: vi.fn().mockResolvedValue({ send: cdpSend, detach: cdpDetach }),
    } as unknown as BrowserContext;

    const out = await clearContextSiteData(fakeContext, {
      profileId: 'p1',
      cookieDomains: ['tiktokshopglobalselling.com'],
      origins: ['https://seller.eu.tiktokshopglobalselling.com'],
    });

    expect(out.result.clearedCookies).toBe(2);
    expect(out.result.clearedOrigins).toEqual(['https://seller.eu.tiktokshopglobalselling.com']);
    expect(clearCookies).toHaveBeenCalledTimes(1);
    expect(cdpSend).toHaveBeenCalledWith('Storage.clearDataForOrigin', {
      origin: 'https://seller.eu.tiktokshopglobalselling.com',
      storageTypes: expect.stringContaining('service_workers'),
    });
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(cdpDetach).toHaveBeenCalledTimes(1);
  });

  it('openProfileUrl 复用同 origin 标签页并置顶聚焦', async () => {
    const goto = vi.fn().mockResolvedValue(undefined);
    const bringToFront = vi.fn().mockResolvedValue(undefined);
    const existing = {
      url: () => 'https://seller.tiktokshopglobalselling.com/home',
      goto,
      bringToFront,
    };
    const fakeContext = {
      pages: () => [existing],
      newPage: vi.fn(),
    } as unknown as BrowserContext;

    const res = await openProfileUrl(fakeContext, {
      profileId: 'p1',
      url: 'https://seller.tiktokshopglobalselling.com/account/login',
      reuseOrigin: true,
      focus: true,
    });

    expect(res.reusedTab).toBe(true);
    expect(goto).toHaveBeenCalledWith(
      'https://seller.tiktokshopglobalselling.com/account/login',
      expect.objectContaining({ waitUntil: 'domcontentloaded' }),
    );
    expect(bringToFront).toHaveBeenCalledTimes(1);
  });
});
