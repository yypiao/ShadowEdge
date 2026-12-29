import type {
  AccountAutofillResult,
  ProfileClearSiteDataInput,
  ProfileClearSiteDataResult,
  ProfileOpenUrlInput,
  ProfileOpenUrlResult,
  RpaGraph,
  Uuid,
} from '@shadowedge/core';
import { ExecutionFailure } from './errors.js';
import type { JsonRecord, LankunRunView } from './protocol.js';
import { isRecord } from './protocol.js';

export const TIKTOK_GS_COOKIE_DOMAINS = [
  'tiktokshopglobalselling.com',
  'tiktokshops.eu',
];
export const TIKTOK_GS_ORIGINS = [
  'https://seller.eu.tiktokshopglobalselling.com',
  'https://seller.tiktokshopglobalselling.com',
];
export const TIKTOK_GS_LOGIN_ORIGIN = 'https://seller.tiktokshopglobalselling.com';
export const TIKTOK_GS_LOGIN_URL = 'https://seller.tiktokshopglobalselling.com/account/login';

const FINAL_PUBLISH_NODES = new Set([
  'submit_publish',
  'wait_post_publish_settle',
  'extract_post_publish',
  'capture_post_publish',
]);

const DEFAULT_VERIFY_TIMEOUT_SEC = 180;
const DEFAULT_HYDRATE_WAIT_MS = 2500;

export interface LankunAuthRecoveryRuntime {
  startWorkflow(input: {
    name: string;
    graph: unknown;
    inputsSchema?: unknown;
    profileId: string;
    inputs: Record<string, unknown>;
  }): Promise<LankunRunView>;
  clearSiteData(input: ProfileClearSiteDataInput): Promise<ProfileClearSiteDataResult>;
  openUrl(input: ProfileOpenUrlInput): Promise<ProfileOpenUrlResult>;
  focusProfile?(profileId: Uuid): Promise<void>;
  autofillProfile(input: {
    profileId: Uuid;
    submit?: boolean;
    targetOrigin?: string;
    allowedDomains?: string[];
  }): Promise<{ accountFound: boolean; result?: AccountAutofillResult }>;
}

const SCRIPT_WAIT_LOGIN_COMPLETE = `
const timeoutSec = Math.max(15, Math.min(600, Number(input.timeoutSec || 180)));
const maxPolls = Math.ceil(timeoutSec / 2);
const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
const isLoginPath = (pathname) => {
  const p = String(pathname || '').toLowerCase();
  return p.startsWith('/account/login') || p.startsWith('/passport/');
};
const detectVerification = (text) => {
  if (/verify to continue|drag the puzzle|slider|security verification|verification code|enter the code|resend code|拼图|滑块|安全验证|验证码/i.test(text)) {
    return true;
  }
  const selectors = [
    '[id*="captcha" i]',
    '[class*="captcha" i]',
    '[class*="secsdk" i]',
    'iframe[src*="captcha" i]',
    'iframe[src*="verify" i]',
  ];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) return true;
    }
  }
  return false;
};
const detectCredentialError = (text) => {
  const m = text.match(
    /(incorrect\\s+(email|phone|account|password)|wrong\\s+password|invalid\\s+password|account\\s+doesn['’]t\\s+exist|password\\s+is\\s+incorrect|账号或密码错误|密码错误|用户名或密码错误|账号不存在)/i
  );
  return m ? m[0] : '';
};

let sawVerification = false;
let settledOutsideLogin = 0;
for (let i = 0; i < maxPolls; i += 1) {
  const host = String(location.hostname || '').toLowerCase();
  const pathname = String(location.pathname || '');
  const onGsHost = host === 'tiktokshopglobalselling.com' || host.endsWith('.tiktokshopglobalselling.com');
  if (onGsHost && !isLoginPath(pathname)) {
    settledOutsideLogin += 1;
    if (settledOutsideLogin >= 2) {
      return { loggedIn: true, href: location.href, sawVerification, polls: i };
    }
  } else {
    settledOutsideLogin = 0;
  }
  const bodyText = normalize(document.body ? document.body.innerText : '').slice(0, 3000);
  if (detectVerification(bodyText)) {
    sawVerification = true;
  } else if (i >= 2) {
    const credErr = detectCredentialError(bodyText);
    if (credErr) {
      return { loggedIn: false, reason: 'INVALID_CREDENTIALS', message: credErr, sawVerification, href: location.href, polls: i };
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
return {
  loggedIn: false,
  reason: sawVerification ? 'CAPTCHA_TIMEOUT' : 'LOGIN_TIMEOUT',
  sawVerification,
  href: location.href,
  polls: maxPolls,
};
`;

export function isAuthExpiredLankunRun(run: LankunRunView): boolean {
  if (run.status !== 'failed') return false;
  const failureNode = run.failure?.nodeId ?? '';
  if (FINAL_PUBLISH_NODES.has(failureNode)) return false;

  const pageUrl = (run.failure?.pageUrl ?? '').toLowerCase();
  const errorText = (run.error ?? '').toLowerCase();
  return (
    errorText.includes('auth_expired') ||
    pageUrl.includes('/account/login') ||
    errorText.includes('/account/login')
  );
}

export function buildWaitLoginCompleteGraph(timeoutSec = DEFAULT_VERIFY_TIMEOUT_SEC): RpaGraph {
  const bounded = Math.max(15, Math.min(600, Math.trunc(timeoutSec)));
  return {
    entry: 'switch_login_tab',
    timeoutMs: (bounded + 45) * 1000,
    nodes: {
      switch_login_tab: {
        id: 'switch_login_tab',
        kind: 'switchTab',
        params: {
          urlIncludes: ['seller.tiktokshopglobalselling.com', 'tiktokshopglobalselling.com'],
          timeout: 10_000,
        },
        next: 'wait_login_complete',
        retries: 0,
      },
      wait_login_complete: {
        id: 'wait_login_complete',
        kind: 'script',
        params: {
          key: 'login_watch',
          code: SCRIPT_WAIT_LOGIN_COMPLETE,
          input: { timeoutSec: bounded },
        },
        retries: 0,
      },
    },
  };
}

function parseWatchOutput(run: LankunRunView): JsonRecord {
  const raw = run.outputs.login_watch;
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) return parsed;
    } catch {
      // ignore invalid JSON
    }
  }
  return {};
}

export async function recoverCrossBorderSession(
  runtime: LankunAuthRecoveryRuntime,
  profileId: Uuid,
  waitForRun: (runId: string) => Promise<LankunRunView>,
  options: { verifyTimeoutSec?: number; hydrateWaitMs?: number } = {},
): Promise<JsonRecord> {
  const verifyTimeoutSec = options.verifyTimeoutSec ?? DEFAULT_VERIFY_TIMEOUT_SEC;
  const hydrateWaitMs = options.hydrateWaitMs ?? DEFAULT_HYDRATE_WAIT_MS;

  const clearResult = await runtime.clearSiteData({
    profileId,
    cookieDomains: TIKTOK_GS_COOKIE_DOMAINS,
    origins: TIKTOK_GS_ORIGINS,
    types: ['cookies', 'storage', 'serviceWorkers'],
  });
  const openResult = await runtime.openUrl({
    profileId,
    url: TIKTOK_GS_LOGIN_URL,
    focus: true,
    reuseOrigin: true,
  });
  if (hydrateWaitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, hydrateWaitMs));
  }

  let autofill: { accountFound: boolean; result?: AccountAutofillResult };
  try {
    autofill = await runtime.autofillProfile({
      profileId,
      submit: true,
      targetOrigin: TIKTOK_GS_LOGIN_ORIGIN,
      allowedDomains: TIKTOK_GS_COOKIE_DOMAINS,
    });
  } catch (error) {
    await runtime.focusProfile?.(profileId).catch(() => undefined);
    throw new ExecutionFailure(
      'needs_attention',
      `登录态已失效，已自动完整退出并打开跨境登录页，但自动填表失败（${error instanceof Error ? error.message : String(error)}）；请在窗口完成登录`,
      'login_required',
      {
        publish_clicked: false,
        cleared_cookies: clearResult.clearedCookies,
        login_url: openResult.url,
      },
    );
  }

  await runtime.focusProfile?.(profileId).catch(() => undefined);

  if (!autofill.accountFound) {
    throw new ExecutionFailure(
      'needs_attention',
      '登录态已失效，已自动完整退出并打开跨境登录页，但该店铺未配置登录账号密码；请手动登录或在店铺配置中补充账号密码',
      'login_required',
      {
        publish_clicked: false,
        cleared_cookies: clearResult.clearedCookies,
        login_url: openResult.url,
      },
    );
  }

  const started = await runtime.startWorkflow({
    name: 'lankun-tiktok-gs-login-watch',
    graph: buildWaitLoginCompleteGraph(verifyTimeoutSec),
    profileId,
    inputs: {},
  });
  const watchRun = await waitForRun(started.id);
  const watchInfo = parseWatchOutput(watchRun);

  if (watchRun.status === 'succeeded' && watchInfo.loggedIn === true) {
    return {
      recovered: true,
      cleared_cookies: clearResult.clearedCookies,
      saw_verification: Boolean(watchInfo.sawVerification),
      href: typeof watchInfo.href === 'string' ? watchInfo.href : '',
    };
  }

  const reason = typeof watchInfo.reason === 'string' ? watchInfo.reason : '';
  if (reason === 'CAPTCHA_TIMEOUT' || watchInfo.sawVerification === true) {
    throw new ExecutionFailure(
      'needs_attention',
      `已自动填入账号密码并提交，但等待人工完成滑块/验证码超时（${verifyTimeoutSec} 秒）；请完成验证后重试`,
      'captcha_required',
      {
        publish_clicked: false,
        cleared_cookies: clearResult.clearedCookies,
        login_watch: watchInfo,
      },
    );
  }
  if (reason === 'INVALID_CREDENTIALS') {
    throw new ExecutionFailure(
      'needs_attention',
      `自动登录被拒绝（${typeof watchInfo.message === 'string' ? watchInfo.message : '账号或密码错误'}），请核对店铺配置中的登录账号密码`,
      'login_required',
      {
        publish_clicked: false,
        cleared_cookies: clearResult.clearedCookies,
        login_watch: watchInfo,
      },
    );
  }
  throw new ExecutionFailure(
    'needs_attention',
    '已自动完整退出并打开跨境登录页，但自动登录未在预期时间内完成；请检查浏览器窗口完成登录',
    'login_required',
    {
      publish_clicked: false,
      cleared_cookies: clearResult.clearedCookies,
      login_watch: watchInfo,
    },
  );
}
