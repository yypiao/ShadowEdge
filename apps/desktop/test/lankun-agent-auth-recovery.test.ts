import { describe, expect, it, vi } from 'vitest';
import {
  isAuthExpiredLankunRun,
  recoverCrossBorderSession,
  TIKTOK_GS_COOKIE_DOMAINS,
  TIKTOK_GS_LOGIN_ORIGIN,
  TIKTOK_GS_LOGIN_URL,
  TIKTOK_GS_ORIGINS,
  type LankunAuthRecoveryRuntime,
} from '../src/main/services/lankun-agent/auth-recovery.js';
import { ExecutionFailure } from '../src/main/services/lankun-agent/errors.js';
import type { LankunRunView } from '../src/main/services/lankun-agent/protocol.js';

describe('lankun-agent auth-recovery', () => {
  it('识别发布前登录失效，但忽略最终发布阶段失败', () => {
    expect(
      isAuthExpiredLankunRun({
        id: 'r1',
        status: 'failed',
        error: '节点 wait_page_ready: Error: AUTH_EXPIRED href=https://seller.eu.tiktokshopglobalselling.com/account/login',
        outputs: {},
        artifacts: [],
        failure: {
          nodeId: 'wait_page_ready',
          pageUrl: 'https://seller.eu.tiktokshopglobalselling.com/account/login',
        },
      }),
    ).toBe(true);

    expect(
      isAuthExpiredLankunRun({
        id: 'r2',
        status: 'failed',
        error: 'AUTH_EXPIRED',
        outputs: {},
        artifacts: [],
        failure: {
          nodeId: 'submit_publish',
          pageUrl: 'https://seller.eu.tiktokshopglobalselling.com/account/login',
        },
      }),
    ).toBe(false);
  });

  it('按方法 A 完整清退、打开跨境登录页、零明文自动填表提交并检测登录恢复', async () => {
    const calls: string[] = [];
    const runtime: LankunAuthRecoveryRuntime = {
      clearSiteData: vi.fn(async (input) => {
        calls.push('clearSiteData');
        expect(input.cookieDomains).toEqual(TIKTOK_GS_COOKIE_DOMAINS);
        expect(input.origins).toEqual(TIKTOK_GS_ORIGINS);
        return { profileId: input.profileId, clearedCookies: 9, clearedOrigins: TIKTOK_GS_ORIGINS };
      }),
      openUrl: vi.fn(async (input) => {
        calls.push('openUrl');
        expect(input.url).toBe(TIKTOK_GS_LOGIN_URL);
        return { profileId: input.profileId, url: input.url, reusedTab: true };
      }),
      autofillProfile: vi.fn(async (input) => {
        calls.push('autofillProfile');
        expect(input.submit).toBe(true);
        expect(input.targetOrigin).toBe(TIKTOK_GS_LOGIN_ORIGIN);
        return {
          accountFound: true,
          result: {
            credentialId: 'c1',
            profileId: input.profileId,
            origin: TIKTOK_GS_LOGIN_ORIGIN,
            submitted: true,
            secondFactorFilled: false,
            usernameFilled: true,
            passwordFilled: true,
          },
        };
      }),
      focusProfile: vi.fn(async () => {
        calls.push('focusProfile');
      }),
      startWorkflow: vi.fn(async () => {
        calls.push('startWorkflow');
        return { id: 'watch-1', status: 'running', outputs: {}, artifacts: [] };
      }),
    };

    const waitForRun = vi.fn(async (runId: string): Promise<LankunRunView> => {
      expect(runId).toBe('watch-1');
      return {
        id: runId,
        status: 'succeeded',
        outputs: {
          login_watch: JSON.stringify({
            loggedIn: true,
            href: 'https://seller.tiktokshopglobalselling.com/homepage',
            sawVerification: false,
          }),
        },
        artifacts: [],
      };
    });

    const outcome = await recoverCrossBorderSession(runtime, 'p-eu2', waitForRun, {
      hydrateWaitMs: 0,
      verifyTimeoutSec: 180,
    });

    expect(calls).toEqual(['clearSiteData', 'openUrl', 'autofillProfile', 'focusProfile', 'startWorkflow']);
    expect(outcome.recovered).toBe(true);
    expect(outcome.cleared_cookies).toBe(9);
  });

  it('遇到滑块/验证码超时时抛出 captcha_required 且标记 publish_clicked=false', async () => {
    const runtime: LankunAuthRecoveryRuntime = {
      clearSiteData: vi.fn(async (input) => ({
        profileId: input.profileId,
        clearedCookies: 4,
        clearedOrigins: [],
      })),
      openUrl: vi.fn(async (input) => ({
        profileId: input.profileId,
        url: input.url,
        reusedTab: false,
      })),
      autofillProfile: vi.fn(async () => ({ accountFound: true })),
      focusProfile: vi.fn(async () => undefined),
      startWorkflow: vi.fn(async () => ({
        id: 'watch-2',
        status: 'running',
        outputs: {},
        artifacts: [],
      })),
    };

    const waitForRun = vi.fn(async (): Promise<LankunRunView> => ({
      id: 'watch-2',
      status: 'succeeded',
      outputs: {
        login_watch: JSON.stringify({
          loggedIn: false,
          reason: 'CAPTCHA_TIMEOUT',
          sawVerification: true,
        }),
      },
      artifacts: [],
    }));

    await expect(
      recoverCrossBorderSession(runtime, 'p-eu2', waitForRun, { hydrateWaitMs: 0 }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof ExecutionFailure &&
        error.outcome === 'needs_attention' &&
        error.code === 'captcha_required' &&
        error.details.publish_clicked === false
      );
    });
  });
});
