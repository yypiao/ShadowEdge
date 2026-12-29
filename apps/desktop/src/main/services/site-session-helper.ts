import { ShadowEdgeError } from '@shadowedge/core';
import type {
  AccountAutofillResult,
  BrowserStorageState,
  ProfileClearSiteDataInput,
  ProfileClearSiteDataResult,
  ProfileOpenUrlInput,
  ProfileOpenUrlResult,
  ProfileSiteDataType,
  Uuid,
} from '@shadowedge/core';
import type { BrowserContext, Locator, Page } from 'patchright';
import { generateTotp } from './totp.js';

const DEFAULT_CLEAR_TYPES: ReadonlyArray<ProfileSiteDataType> = [
  'cookies',
  'storage',
  'serviceWorkers',
];

const PLACEHOLDER_ORIGIN_HOSTS = new Set(['account.juejie.local']);
const MULTIPART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.cn', 'net.cn', 'org.cn', 'com.hk', 'com.tw',
  'com.au', 'com.br', 'com.mx', 'com.sg', 'com.my', 'co.jp', 'co.kr',
]);

export interface AutofillCredentialPayload {
  accountId: Uuid;
  profileId: Uuid;
  siteOrigin: string;
  username: string;
  password?: string;
  totpSecret?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  totp?: { selector: string; digits: 6 | 8; period: number };
}

export interface AutofillSiteOptions {
  submit?: boolean;
  targetOrigin?: string;
  allowedDomains?: string[];
  preFillClickSelectors?: string[];
  submitSelector?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeCookieDomain(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!cleaned || cleaned.includes('/') || cleaned.includes('*') || !/^[a-z0-9.-]+$/.test(cleaned)) {
    throw new ShadowEdgeError('E_INVALID_INPUT', `无效的站点域名: ${raw}`);
  }
  return cleaned;
}

export function normalizeHttpOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ShadowEdgeError('E_INVALID_INPUT', `无效的站点 Origin: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ShadowEdgeError('E_INVALID_INPUT', `仅支持 http/https 协议: ${raw}`);
  }
  return parsed.origin;
}

export function normalizeHttpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ShadowEdgeError('E_INVALID_INPUT', `无效的目标网址: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ShadowEdgeError('E_INVALID_INPUT', `仅支持 http/https 网址: ${raw}`);
  }
  return parsed.toString();
}

export function domainMatchesCookieHost(cookieDomain: string, targetDomain: string): boolean {
  const host = cookieDomain.trim().toLowerCase().replace(/^\.+/, '');
  return host === targetDomain || host.endsWith(`.${targetDomain}`);
}

export function registrableDomain(hostname: string): string {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTIPART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function isPlaceholderSiteOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return PLACEHOLDER_ORIGIN_HOSTS.has(host) || host.endsWith('.platform.local');
  } catch {
    return false;
  }
}

export function isOriginAllowedForCredential(
  pageOrigin: string,
  credentialOrigin: string,
  options?: Pick<AutofillSiteOptions, 'targetOrigin' | 'allowedDomains'>,
): boolean {
  let pageUrl: URL;
  try {
    pageUrl = new URL(pageOrigin);
  } catch {
    return false;
  }
  if (pageUrl.protocol !== 'http:' && pageUrl.protocol !== 'https:') return false;

  const allowedDomains = (options?.allowedDomains ?? []).map(normalizeCookieDomain);
  const pageMatchesAllowed =
    allowedDomains.length > 0 &&
    allowedDomains.some((domain) => domainMatchesCookieHost(pageUrl.hostname, domain));

  if (options?.targetOrigin) {
    const expectedTarget = normalizeHttpOrigin(options.targetOrigin);
    if (pageUrl.origin !== expectedTarget) return false;
  }

  if (pageUrl.origin === credentialOrigin) return true;

  if (isPlaceholderSiteOrigin(credentialOrigin)) {
    return Boolean(options?.targetOrigin) || pageMatchesAllowed;
  }

  try {
    const credUrl = new URL(credentialOrigin);
    if (credUrl.protocol !== pageUrl.protocol) return false;
    if (registrableDomain(pageUrl.hostname) === registrableDomain(credUrl.hostname)) {
      return true;
    }
  } catch {
    return false;
  }

  return pageMatchesAllowed;
}

export function pruneStorageStateForSite(
  state: BrowserStorageState | undefined,
  cookieDomains: string[],
  origins: string[],
  types: ReadonlyArray<ProfileSiteDataType>,
): BrowserStorageState | undefined {
  if (!state) return undefined;
  const clearCookies = types.includes('cookies');
  const clearStorage = types.includes('storage') || types.includes('serviceWorkers');
  const originSet = new Set(origins);

  const cookies = clearCookies
    ? state.cookies.filter(
        (cookie) => !cookieDomains.some((domain) => domainMatchesCookieHost(cookie.domain, domain)),
      )
    : state.cookies;
  const nextOrigins = clearStorage
    ? state.origins.filter((entry) => !originSet.has(entry.origin))
    : state.origins;
  const sessionStorage =
    clearStorage && state.sessionStorage
      ? state.sessionStorage.filter((entry) => !originSet.has(entry.origin))
      : state.sessionStorage;

  return {
    ...state,
    cookies,
    origins: nextOrigins,
    ...(sessionStorage ? { sessionStorage } : {}),
  };
}

function buildCdpStorageTypes(types: ReadonlyArray<ProfileSiteDataType>): string[] {
  const result = new Set<string>();
  if (types.includes('storage')) {
    result.add('local_storage');
    result.add('indexeddb');
    result.add('websql');
    result.add('file_systems');
  }
  if (types.includes('serviceWorkers')) {
    result.add('service_workers');
  }
  if (types.includes('cache')) {
    result.add('cache_storage');
  }
  return [...result];
}

export async function clearContextSiteData(
  context: BrowserContext,
  input: ProfileClearSiteDataInput,
): Promise<{
  result: ProfileClearSiteDataResult;
  normalizedDomains: string[];
  normalizedOrigins: string[];
  types: ProfileSiteDataType[];
}> {
  const types: ProfileSiteDataType[] =
    input.types && input.types.length > 0 ? [...new Set(input.types)] : [...DEFAULT_CLEAR_TYPES];
  const normalizedOrigins = [...new Set((input.origins ?? []).map(normalizeHttpOrigin))];
  const domainSet = new Set<string>((input.cookieDomains ?? []).map(normalizeCookieDomain));
  if (domainSet.size === 0 && types.includes('cookies')) {
    for (const origin of normalizedOrigins) {
      domainSet.add(new URL(origin).hostname.toLowerCase());
    }
  }
  const normalizedDomains = [...domainSet];
  if (normalizedDomains.length === 0 && normalizedOrigins.length === 0) {
    throw new ShadowEdgeError('E_INVALID_INPUT', '请至少指定一个要清理的站点域名或 Origin');
  }

  let clearedCookies = 0;
  if (types.includes('cookies') && normalizedDomains.length > 0) {
    const liveCookies = await context.cookies();
    clearedCookies = liveCookies.filter((cookie) =>
      normalizedDomains.some((domain) => domainMatchesCookieHost(cookie.domain, domain)),
    ).length;
    for (const domain of normalizedDomains) {
      const pattern = new RegExp(`(^|\\.)${escapeRegExp(domain)}$`, 'i');
      await context.clearCookies({ domain: pattern });
    }
  }

  const cdpStorageTypes = buildCdpStorageTypes(types);
  const clearedOrigins: string[] = [];
  if (cdpStorageTypes.length > 0 && normalizedOrigins.length > 0) {
    const existingPages = context.pages();
    const targetPage = existingPages[0] ?? (await context.newPage());
    const cdp = await context.newCDPSession(targetPage);
    try {
      const storageTypes = cdpStorageTypes.join(',');
      for (const origin of normalizedOrigins) {
        await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes });
        clearedOrigins.push(origin);
      }
    } finally {
      await cdp.detach().catch(() => undefined);
    }

    if (types.includes('storage')) {
      const originSet = new Set(normalizedOrigins);
      for (const page of context.pages()) {
        let pageOrigin = '';
        try {
          pageOrigin = new URL(page.url()).origin;
        } catch {
          continue;
        }
        if (!originSet.has(pageOrigin)) continue;
        await page
          .evaluate(() => {
            try {
              window.sessionStorage.clear();
            } catch {
              // ignore restricted storage
            }
            try {
              window.localStorage.clear();
            } catch {
              // ignore restricted storage
            }
          })
          .catch(() => undefined);
      }
    }
  }

  return {
    result: {
      profileId: input.profileId,
      clearedCookies,
      clearedOrigins,
    },
    normalizedDomains,
    normalizedOrigins,
    types,
  };
}

export async function openProfileUrl(
  context: BrowserContext,
  input: ProfileOpenUrlInput,
): Promise<ProfileOpenUrlResult> {
  const url = normalizeHttpUrl(input.url);
  const targetOrigin = new URL(url).origin;
  const pages = context.pages();
  let targetPage: Page | undefined;
  let reusedTab = false;

  if (input.reuseOrigin) {
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const candidate = pages[i]!;
      try {
        if (new URL(candidate.url()).origin === targetOrigin) {
          targetPage = candidate;
          reusedTab = true;
          break;
        }
      } catch {
        // ignore invalid url
      }
    }
  }
  if (!targetPage) {
    const blank = pages.find((page) => page.url() === 'about:blank');
    if (blank) {
      targetPage = blank;
      reusedTab = true;
    } else {
      targetPage = await context.newPage();
    }
  }

  await targetPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  if (input.focus !== false) {
    await targetPage.bringToFront().catch(() => undefined);
  }
  return {
    profileId: input.profileId,
    url: targetPage.url() || url,
    reusedTab,
  };
}

async function firstVisibleLocator(page: Page, selectors: string[]): Promise<Locator | undefined> {
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count();
    for (let i = 0; i < Math.min(count, 12); i += 1) {
      const item = locator.nth(i);
      if (await item.isVisible().catch(() => false)) {
        return item;
      }
    }
  }
  return undefined;
}

async function findVisibleUsernameInput(page: Page, username: string, customSelector?: string): Promise<Locator | undefined> {
  if (customSelector) {
    const custom = await firstVisibleLocator(page, [customSelector]);
    if (custom) return custom;
  }
  const isEmail = username.includes('@');
  const selectors = isEmail
    ? [
        'input[type="email"]',
        'input[name*="email" i]',
        'input[autocomplete="email"]',
        'input[autocomplete="username"]',
        'input[placeholder*="email" i]',
        'input[placeholder*="邮箱"]',
        'input[name*="user" i]',
        'input[name*="account" i]',
        'input[type="text"]',
      ]
    : [
        'input[type="tel"]',
        'input[name*="mobile" i]',
        'input[name*="phone" i]',
        'input[autocomplete="tel"]',
        'input[autocomplete="username"]',
        'input[name*="user" i]',
        'input[name*="account" i]',
        'input[name*="login" i]',
        'input[type="text"]',
      ];

  const excludedAttrPattern = /search|country|region|area|code|captcha|otp|verify|搜索|国家|地区|验证码/i;
  const phoneAttrPattern = /mobile|phone|手机号|电话/i;
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count();
    for (let i = 0; i < Math.min(count, 12); i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      if (!(await item.isEnabled().catch(() => false))) continue;
      const meta = await item
        .evaluate((el) => {
          const input = el as HTMLInputElement;
          return `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') ?? ''}`;
        })
        .catch(() => '');
      if (selector === 'input[type="text"]' && excludedAttrPattern.test(meta)) continue;
      if (isEmail && selector === 'input[type="text"]' && phoneAttrPattern.test(meta) && !/email|邮箱|user|account/i.test(meta)) {
        continue;
      }
      if (excludedAttrPattern.test(meta) && !/email|mobile|phone|user|account/i.test(meta)) continue;
      return item;
    }
  }
  return undefined;
}

async function trySwitchLoginModeIfNeeded(page: Page, username: string): Promise<void> {
  const isEmail = username.includes('@');
  const targetPattern = isEmail
    ? /^(log\s*in\s*with\s*email|sign\s*in\s*with\s*email|use\s*email|email\s*log\s*in|email|使用邮箱登录|用邮箱登录|邮箱登录|使用电子邮箱登录|电子邮箱登录|邮箱)$/i
    : /^(log\s*in\s*with\s*phone|sign\s*in\s*with\s*phone|use\s*phone|phone\s*number|phone|使用手机号登录|使用手机登录|用手机号登录|手机号登录|手机登录)$/i;
  const clicked = await page
    .evaluate((patternSource) => {
      const regex = new RegExp(patternSource, 'i');
      const visible = (el: Element): boolean => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden'
        );
      };
      const candidates = Array.from(
        document.querySelectorAll('button, a, [role="tab"], [role="button"], span, div'),
      );
      const matches: HTMLElement[] = [];
      for (const el of candidates) {
        if (!visible(el)) continue;
        const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 40) continue;
        if (regex.test(text)) {
          matches.push(el as HTMLElement);
        }
      }
      if (matches.length === 0) return false;
      // 优先点击最内层叶子元素（如 <span class="panel-item">使用邮箱登录</span>），避免点到外层容器。
      matches.sort((a, b) => a.children.length - b.children.length);
      matches[0]!.click();
      return true;
    }, targetPattern.source)
    .catch(() => false);
  if (clicked) {
    await page.waitForTimeout(450);
  }
}

async function findVisiblePasswordInput(page: Page, customSelector?: string): Promise<Locator | undefined> {
  const selectors = [
    ...(customSelector ? [customSelector] : []),
    'input[type="password"][name="password"]',
    'input[type="password"][name="pwd"]',
    'input[type="password"][autocomplete="current-password"]',
    'input[type="password"]',
  ];
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count();
    for (let i = 0; i < Math.min(count, 10); i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      if (!(await item.isEnabled().catch(() => false))) continue;
      const name = (await item.getAttribute('name').catch(() => null)) ?? '';
      if (/^repwd$|confirm|repeat/i.test(name) && count > 1) continue;
      return item;
    }
  }
  return undefined;
}

async function findVisibleSubmitButton(page: Page, customSelector?: string): Promise<Locator | undefined> {
  if (customSelector) {
    const custom = await firstVisibleLocator(page, [customSelector]);
    if (custom) return custom;
  }
  const direct = await firstVisibleLocator(page, [
    'button[type="submit"]',
    'input[type="submit"]',
  ]);
  if (direct && (await direct.isEnabled().catch(() => false))) return direct;

  const buttons = page.locator('button');
  const count = await buttons.count();
  const labelPattern = /^(log\s*in|sign\s*in|verify|confirm|continue|next|submit|登录|登陆|确认|验证|提交|下一步)$/i;
  for (let i = 0; i < Math.min(count, 20); i += 1) {
    const item = buttons.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    if (!(await item.isEnabled().catch(() => false))) continue;
    const text = ((await item.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    if (labelPattern.test(text)) {
      return item;
    }
  }
  return undefined;
}

async function tryFillPostSubmitTotp(
  page: Page,
  payload: AutofillCredentialPayload,
  assertStillAllowed: () => void,
  submitSelector?: string,
): Promise<boolean> {
  if (!payload.totpSecret) return false;
  const digits = payload.totp?.digits ?? 6;
  const otpSelectors = [
    ...(payload.totp?.selector ? [payload.totp.selector] : []),
    'input[autocomplete="one-time-code"]',
    'input[name*="totp" i]',
    'input[name*="otp" i]',
    '#TikTok_Ads_SSO_Login_Code_Input',
    'input[name="code"]',
    'input[placeholder*="验证码"]',
    'input[placeholder*="verification code" i]',
    'input[placeholder*="authenticator" i]',
  ];

  let triedSwitchToAuthenticator = false;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    await page.waitForTimeout(500);
    let pathname = '';
    try {
      const url = new URL(page.url());
      pathname = url.pathname.toLowerCase();
      assertStillAllowed();
    } catch {
      return false;
    }
    if (!pathname.includes('login') && !pathname.includes('passport') && !pathname.includes('verify') && !pathname.includes('2fa')) {
      return false;
    }

    const bodyText = await page
      .evaluate(() => (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 2000))
      .catch(() => '');

    const isAuthenticatorPrompt =
      /authenticator|google\s*authenticator|totp|身份验证器|验证器应用|动态口令/i.test(bodyText);
    const isEmailOrSmsPrompt =
      !isAuthenticatorPrompt &&
      /(验证码已发送至|sent\s+to\s+[^\s]+@|email\s+verification\s+code|sms\s+code|邮箱验证码|短信验证码)/i.test(
        bodyText,
      );

    if (isEmailOrSmsPrompt && !triedSwitchToAuthenticator) {
      const switched = await page
        .evaluate(() => {
          const pattern =
            /(authenticator|身份验证器|验证器应用|try\s+another\s+way|use\s+another\s+method|switch\s+verification|更换验证方式|其他验证方式)/i;
          const matches: HTMLElement[] = [];
          for (const el of Array.from(
            document.querySelectorAll('button, a, [role="button"], [role="tab"], span, div'),
          )) {
            const r = el.getBoundingClientRect();
            const cs = window.getComputedStyle(el);
            if (r.width <= 0 || r.height <= 0 || cs.display === 'none' || cs.visibility === 'hidden') {
              continue;
            }
            const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (txt && txt.length <= 48 && pattern.test(txt)) {
              matches.push(el as HTMLElement);
            }
          }
          if (matches.length === 0) return false;
          matches.sort((a, b) => a.children.length - b.children.length);
          matches[0]!.click();
          return true;
        })
        .catch(() => false);
      triedSwitchToAuthenticator = true;
      if (switched) {
        await page.waitForTimeout(600);
        continue;
      }
      // 当前仅提示邮箱/短信验证码且无切换身份验证器入口，不把 TOTP 误填进邮箱验证码框。
      return false;
    }

    const otpInput = await firstVisibleLocator(page, otpSelectors);
    if (!otpInput) continue;
    // 若仍停留在纯邮箱/短信验证码页，跳过误填。
    if (isEmailOrSmsPrompt) continue;

    assertStillAllowed();
    const code = generateTotp(payload.totpSecret, Date.now(), { digits, period: 30 });
    await otpInput.fill(code);
    await page.waitForTimeout(250);
    const confirmBtn = await findVisibleSubmitButton(page, submitSelector ?? payload.submitSelector);
    if (confirmBtn) {
      await confirmBtn.click().catch(() => undefined);
    }
    return true;
  }
  return false;
}

export async function autofillContextCredentials(
  context: BrowserContext,
  payload: AutofillCredentialPayload,
  options: AutofillSiteOptions = {},
): Promise<AccountAutofillResult> {
  const pages = context.pages();
  let targetPage: Page | undefined;
  let matchedOrigin = '';
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const candidate = pages[i]!;
    let pageOrigin = '';
    try {
      pageOrigin = new URL(candidate.url()).origin;
    } catch {
      continue;
    }
    if (isOriginAllowedForCredential(pageOrigin, payload.siteOrigin, options)) {
      targetPage = candidate;
      matchedOrigin = pageOrigin;
      break;
    }
  }
  if (!targetPage) {
    throw new ShadowEdgeError(
      'E_ACCOUNT_ORIGIN_MISMATCH',
      `未在运行中的环境找到匹配站点 ${options.targetOrigin ?? payload.siteOrigin} 的页面`,
    );
  }

  const assertStillAllowed = (): void => {
    let currentOrigin = '';
    try {
      currentOrigin = new URL(targetPage!.url()).origin;
    } catch {
      // handled below
    }
    if (!currentOrigin || !isOriginAllowedForCredential(currentOrigin, payload.siteOrigin, options)) {
      throw new ShadowEdgeError('E_ACCOUNT_ORIGIN_MISMATCH', '页面 origin 已变化，已停止填充');
    }
    matchedOrigin = currentOrigin;
  };

  await targetPage.bringToFront().catch(() => undefined);

  if (options.preFillClickSelectors && options.preFillClickSelectors.length > 0) {
    const preBtn = await firstVisibleLocator(targetPage, options.preFillClickSelectors);
    if (preBtn) {
      await preBtn.click().catch(() => undefined);
      await targetPage.waitForTimeout(350);
    }
  }

  let usernameInput = await findVisibleUsernameInput(
    targetPage,
    payload.username,
    payload.usernameSelector,
  );
  if (
    !usernameInput ||
    (payload.username.includes('@') &&
      ((await usernameInput.getAttribute('type').catch(() => '')) ?? '').toLowerCase() === 'tel')
  ) {
    await trySwitchLoginModeIfNeeded(targetPage, payload.username);
    usernameInput = await findVisibleUsernameInput(
      targetPage,
      payload.username,
      payload.usernameSelector,
    );
  }

  let passwordInput = await findVisiblePasswordInput(targetPage, payload.passwordSelector);
  if (!passwordInput) {
    // 某些站点默认停在“验证码登录”页，尝试切回密码登录再检测。
    await targetPage
      .evaluate(() => {
        const regex =
          /^(log\s*in\s*with\s*password|sign\s*in\s*with\s*password|use\s*password|password\s*log\s*in|使用密码登录|用密码登录|密码登录|账号密码登录)$/i;
        const matches: HTMLElement[] = [];
        for (const el of Array.from(
          document.querySelectorAll('button, a, [role="tab"], [role="button"], span'),
        )) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (text.length <= 36 && regex.test(text)) {
            matches.push(el as HTMLElement);
          }
        }
        if (matches.length > 0) {
          matches.sort((a, b) => a.children.length - b.children.length);
          matches[0]!.click();
        }
      })
      .catch(() => undefined);
    await targetPage.waitForTimeout(400);
    passwordInput = await findVisiblePasswordInput(targetPage, payload.passwordSelector);
  }

  if (!passwordInput) {
    throw new ShadowEdgeError('E_ACCOUNT_SELECTOR_UNSAFE', '当前页面未找到可见的安全密码输入框');
  }
  const passwordType = (await passwordInput.getAttribute('type').catch(() => null))?.toLowerCase();
  if (passwordType !== 'password') {
    throw new ShadowEdgeError('E_ACCOUNT_SELECTOR_UNSAFE', '密码选择器没有指向 type=password 的输入框');
  }

  let usernameFilled = false;
  if (usernameInput && payload.username) {
    assertStillAllowed();
    await usernameInput.fill(payload.username);
    usernameFilled = true;
  }

  let passwordFilled = false;
  if (payload.password) {
    assertStillAllowed();
    await passwordInput.fill(payload.password);
    passwordFilled = true;
  }

  let secondFactorFilled = false;
  if (payload.totpSecret) {
    const digits = payload.totp?.digits ?? 6;
    const otpSelectors = [
      ...(payload.totp?.selector ? [payload.totp.selector] : []),
      'input[autocomplete="one-time-code"]',
      'input[name*="otp" i]',
      'input[name*="totp" i]',
    ];
    const otpInput = await firstVisibleLocator(targetPage, otpSelectors);
    if (otpInput) {
      assertStillAllowed();
      const code = generateTotp(payload.totpSecret, Date.now(), { digits, period: 30 });
      await otpInput.fill(code);
      secondFactorFilled = true;
    }
  }

  let submitted = false;
  if (options.submit === true && (!payload.username || usernameFilled)) {
    assertStillAllowed();
    const submitBtn = await findVisibleSubmitButton(
      targetPage,
      options.submitSelector ?? payload.submitSelector,
    );
    if (submitBtn) {
      await submitBtn.click();
      submitted = true;
      if (payload.totpSecret && !secondFactorFilled) {
        secondFactorFilled = await tryFillPostSubmitTotp(
          targetPage,
          payload,
          assertStillAllowed,
          options.submitSelector,
        );
      }
    }
  }

  return {
    credentialId: payload.accountId,
    profileId: payload.profileId,
    origin: matchedOrigin,
    submitted,
    secondFactorFilled,
    usernameFilled,
    passwordFilled,
  };
}
