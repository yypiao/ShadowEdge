import { describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { buildLaunchConfig } from '../src/drivers/patchright.js';
import type { KernelLaunchSpec } from '../src/driver.js';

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

describe('Patchright 驱动启动配置', () => {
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

  it('允许站点写入剪贴板但不允许读取，并保留画像地理位置权限', () => {
    const spec = makeSpec();
    spec.profile.fingerprint.geolocation = { latitude: 1, longitude: 2, accuracy: 3 };
    const { contextOptions } = buildLaunchConfig(spec);
    expect(contextOptions.permissions).toContain('clipboard-write');
    expect(contextOptions.permissions).not.toContain('clipboard-read');
    expect(contextOptions.permissions).toContain('geolocation');

    const withoutGeolocation = makeSpec();
    withoutGeolocation.profile.fingerprint.geolocation = undefined;
    expect(buildLaunchConfig(withoutGeolocation).contextOptions.permissions).toEqual([
      'clipboard-write',
    ]);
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
