import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import {
  buildLaunchConfig,
  clearCrashExitMarker,
  ensureNotificationPermissionDefault,
} from '../src/drivers/patchright.js';
import type { KernelLaunchSpec } from '../src/driver.js';

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeUserDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shadowedge-notifications-'));
  temporaryDirs.push(dir);
  return dir;
}

function writePreferences(userDataDir: string, value: unknown): void {
  const defaultDir = join(userDataDir, 'Default');
  mkdirSync(defaultDir, { recursive: true });
  writeFileSync(join(defaultDir, 'Preferences'), JSON.stringify(value), 'utf8');
}

function readPreferences(userDataDir: string): unknown {
  return JSON.parse(readFileSync(join(userDataDir, 'Default', 'Preferences'), 'utf8'));
}

function makeSpec(
  overrides: Partial<KernelLaunchSpec['options']> = {},
  proxy?: KernelLaunchSpec['proxy'],
): KernelLaunchSpec {
  const now = new Date().toISOString();
  const profile: BrowserProfile = {
    id: 'p1',
    orgId: 'local',
    name: 't',
    kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: 'driver-test' }),
    ownerId: 'local-user',
    sharedWith: [],
    storage: { userDataDir: 'profiles/p1' },
    startupUrls: [],
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
  return { profile, options: { profileId: 'p1', ...overrides }, proxy };
}

describe('网站通知权限默认值', () => {
  it('没有偏好时恢复为逐站询问', () => {
    const userDataDir = makeUserDataDir();

    ensureNotificationPermissionDefault(userDataDir);

    expect(readPreferences(userDataDir)).toMatchObject({
      profile: { default_content_setting_values: { notifications: 3 } },
    });
  });

  it('保留其他内容设置和逐站点例外', () => {
    const userDataDir = makeUserDataDir();
    const siteException = { setting: 2, lastModified: '2026-12-21T00:00:00Z' };
    writePreferences(userDataDir, {
      otherSetting: true,
      profile: {
        default_content_setting_values: { javascript: 1 },
        content_settings: { exceptions: { notifications: { 'https://example.com': siteException } } },
      },
    });

    ensureNotificationPermissionDefault(userDataDir);

    expect(readPreferences(userDataDir)).toMatchObject({
      otherSetting: true,
      profile: {
        default_content_setting_values: { javascript: 1, notifications: 3 },
        content_settings: { exceptions: { notifications: { 'https://example.com': siteException } } },
      },
    });
  });

  it.each([1, 2, 3])('不覆盖用户已选择的全局通知设置 %s', (notifications) => {
    const userDataDir = makeUserDataDir();
    writePreferences(userDataDir, {
      profile: { default_content_setting_values: { notifications } },
    });

    ensureNotificationPermissionDefault(userDataDir);

    expect(readPreferences(userDataDir)).toMatchObject({
      profile: { default_content_setting_values: { notifications } },
    });
  });

  it('偏好文件损坏时不阻断启动', () => {
    const userDataDir = makeUserDataDir();
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{broken', 'utf8');

    expect(() => ensureNotificationPermissionDefault(userDataDir)).not.toThrow();
  });
});

describe('崩溃恢复气泡抑制与退出标记复位', () => {
  it('将 Crashed 和 exited_cleanly=false 复位为正常退出并保留其余字段', () => {
    const userDataDir = makeUserDataDir();
    writePreferences(userDataDir, {
      otherSetting: 'keep',
      profile: {
        name: 'Profile 1',
        exit_type: 'Crashed',
        exited_cleanly: false,
      },
    });

    clearCrashExitMarker(userDataDir);

    expect(readPreferences(userDataDir)).toEqual({
      otherSetting: 'keep',
      profile: {
        name: 'Profile 1',
        exit_type: 'Normal',
        exited_cleanly: true,
      },
    });
  });

  it('仅含 exit_type=Crashed 时复位为 Normal 且不凭空新增字段', () => {
    const userDataDir = makeUserDataDir();
    writePreferences(userDataDir, {
      profile: {
        name: 'Profile 1',
        exit_type: 'Crashed',
      },
    });

    clearCrashExitMarker(userDataDir);

    expect(readPreferences(userDataDir)).toEqual({
      profile: {
        name: 'Profile 1',
        exit_type: 'Normal',
      },
    });
  });

  it('正常退出或文件缺失/损坏时安全跳过', () => {
    const freshDir = makeUserDataDir();
    expect(() => clearCrashExitMarker(freshDir)).not.toThrow();

    const normalDir = makeUserDataDir();
    const raw = '{"profile":{"exit_type":"SessionEnded","name":"Keep"}}';
    mkdirSync(join(normalDir, 'Default'), { recursive: true });
    writeFileSync(join(normalDir, 'Default', 'Preferences'), raw, 'utf8');
    clearCrashExitMarker(normalDir);
    expect(readFileSync(join(normalDir, 'Default', 'Preferences'), 'utf8')).toBe(raw);

    const brokenDir = makeUserDataDir();
    mkdirSync(join(brokenDir, 'Default'), { recursive: true });
    writeFileSync(join(brokenDir, 'Default', 'Preferences'), '{broken', 'utf8');
    expect(() => clearCrashExitMarker(brokenDir)).not.toThrow();
  });
});

describe('Patchright 驱动启动配置', () => {
  it('启动参数关闭 Chromium 原生崩溃恢复气泡', () => {
    const { args } = buildLaunchConfig(makeSpec());
    expect(args).toContain('--hide-crash-restore-bubble');
  });

  it('WebRTC 非代理 UDP 强制禁用（T0 泄漏修复）', () => {
    const { args } = buildLaunchConfig(makeSpec());
    expect(args).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  });

  it('不传递会触发 Chromium 警告条的 AutomationControlled 开关', () => {
    const { args, ignoredDefaultArgs, injectionScript } = buildLaunchConfig(makeSpec());
    expect(args.some((arg) => arg.startsWith('--disable-blink-features'))).toBe(false);
    expect(ignoredDefaultArgs).toContain('--disable-blink-features=AutomationControlled');
    expect(injectionScript).toContain("_def(_navProto, 'webdriver', () => false)");
  });

  it('恢复 Chromium HTTPS 升级，同时保留 Patchright 其他默认禁用项', () => {
    const { args, ignoredDefaultArgs } = buildLaunchConfig(makeSpec());
    const replacement = args.find((arg) => arg.startsWith('--disable-features='));
    const original = ignoredDefaultArgs.find((arg) => arg.startsWith('--disable-features='));
    expect(replacement).toBeDefined();
    expect(original).toBeDefined();

    const features = (arg: string | undefined) =>
      new Set(arg?.slice('--disable-features='.length).split(',') ?? []);
    const replaced = features(replacement);
    expect(replaced.has('HttpsUpgrades')).toBe(false);
    expect([...replaced].sort()).toEqual(
      [...features(original)].filter((feature) => feature !== 'HttpsUpgrades').sort(),
    );
  });

  it('多实例分别使用自身环境名并保留额外参数顺序', () => {
    const spec = makeSpec({ extraArgs: ['--window-name=caller-override'] });
    spec.profile.name = '英国2 · TikTok';
    const { args } = buildLaunchConfig(spec);
    expect(args).toContain('--window-name=英国2 · TikTok');
    expect(args.indexOf('--window-name=英国2 · TikTok')).toBeLessThan(
      args.indexOf('--window-name=caller-override'),
    );

    const other = makeSpec();
    other.profile.name = '美国3 · Amazon';
    const otherArgs = buildLaunchConfig(other).args;
    expect(otherArgs).toContain('--window-name=美国3 · Amazon');
    expect(otherArgs).not.toContain('--window-name=英国2 · TikTok');
  });

  it('headless 一律拒绝（T0 探针可识别）', () => {
    expect(() => buildLaunchConfig(makeSpec({ headless: true }))).toThrowError(/headless/);
  });

  it('上下文选项映射画像字段', () => {
    const spec = makeSpec();
    const { contextOptions } = buildLaunchConfig(spec);
    expect(contextOptions.userAgent).toBe(spec.profile.fingerprint.userAgent);
    expect(contextOptions.timezoneId).toBe(spec.profile.fingerprint.timezone);
    expect(contextOptions.locale).toBe(spec.profile.fingerprint.languages[0]);
    expect(contextOptions.viewport).toBeNull();
    expect(contextOptions.extraHTTPHeaders?.['sec-ch-ua']).toContain('"Chromium"');
    expect(contextOptions.extraHTTPHeaders?.['sec-ch-ua-platform']).toBe('"Windows"');
    expect(contextOptions.headless).toBe(false);
    expect(contextOptions.chromiumSandbox).toBe(true);
  });

  it('自研内核使用原生 UA，避免 Playwright 从 UA 重推高熵 Client Hints', () => {
    const spec = makeSpec();
    const { args, contextOptions } = buildLaunchConfig(spec, undefined, undefined, true);
    expect(args).toContain(`--user-agent=${spec.profile.fingerprint.userAgent}`);
    expect(contextOptions.userAgent).toBeUndefined();
    expect(contextOptions.locale).toBe(spec.profile.fingerprint.languages[0]);

    const fallback = buildLaunchConfig(spec);
    expect(fallback.args.some((arg) => arg.startsWith('--user-agent='))).toBe(false);
    expect(fallback.contextOptions.userAgent).toBe(spec.profile.fingerprint.userAgent);
  });

  it('启动配置不使用会拒绝其他权限的整体授权，避免连带阻止通知询问', () => {
    const spec = makeSpec();
    spec.profile.fingerprint.geolocation = { latitude: 1, longitude: 2, accuracy: 3 };
    const { contextOptions } = buildLaunchConfig(spec);
    expect(contextOptions.permissions).toBeUndefined();

    const withoutGeolocation = makeSpec();
    withoutGeolocation.profile.fingerprint.geolocation = undefined;
    expect(buildLaunchConfig(withoutGeolocation).contextOptions.permissions).toBeUndefined();
  });

  it('代理映射含凭据', () => {
    const { contextOptions } = buildLaunchConfig(
      makeSpec({}, { server: 'socks5://1.2.3.4:1080', username: 'u', password: 'p' }),
    );
    expect(contextOptions.proxy).toEqual({
      server: 'socks5://1.2.3.4:1080',
      username: 'u',
      password: 'p',
    });
  });

  it('remoteDebugging 时注入 CDP 端口参数', () => {
    const { args } = buildLaunchConfig(makeSpec({ remoteDebugging: true }), 19333);
    expect(args).toContain('--remote-debugging-port=19333');
  });

  it('注入脚本与画像确定性一致', () => {
    const a = buildLaunchConfig(makeSpec());
    const b = buildLaunchConfig(makeSpec());
    expect(a.injectionScript).toBe(b.injectionScript);
  });
});

describe('实例个性化启动参数', () => {
  it('原生窗口使用独立短名称，缺省仍使用环境名称', () => {
    const base = makeSpec();
    const configured = buildLaunchConfig({
      ...base,
      profile: {
        ...base.profile,
        appearance: { icon: 'briefcase', color: 'orange', label: 'US-01' },
      },
    });
    expect(configured.args).toContain('--window-name=US-01');

    const fallback = buildLaunchConfig(base);
    expect(fallback.args).toContain(`--window-name=${base.profile.name}`);
  });
});
