import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE_APPEARANCE,
  getProfileDisplayName,
  resolveProfileAppearance,
} from '../src/profile-appearance.js';

describe('浏览器实例外观', () => {
  it('旧环境使用默认外观和完整环境名称', () => {
    const profile = { name: '美国店铺 01' };
    expect(resolveProfileAppearance(profile)).toEqual(DEFAULT_PROFILE_APPEARANCE);
    expect(DEFAULT_PROFILE_APPEARANCE.icon).toBe('junjie');
    // 用户主动选择的 Chrome 图标仍可保留，只有缺省值切换为钧界。
    expect(resolveProfileAppearance({ appearance: { icon: 'chrome', color: 'blue' } }).icon).toBe('chrome');
    expect(getProfileDisplayName(profile)).toBe('美国店铺 01');
  });

  it('短名称覆盖环境名称，空白短名称回退', () => {
    expect(getProfileDisplayName({
      name: '美国店铺 01',
      appearance: { icon: 'store', color: 'orange', label: 'US-01' },
    })).toBe('US-01');
    expect(getProfileDisplayName({
      name: '美国店铺 01',
      appearance: { icon: 'store', color: 'orange', label: '  ' },
    })).toBe('美国店铺 01');
  });
});
