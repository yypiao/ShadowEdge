import { describe, expect, it, vi } from 'vitest';
import { ensureProfileRunning } from '../src/main/services/profile-runtime.js';

describe('ensureProfileRunning', () => {
  it('环境空闲时先启动，再允许提交流程', async () => {
    const events: string[] = [];
    const launch = vi.fn(async () => { events.push('launched'); });
    const isActive = vi.fn(() => false);

    const launched = await ensureProfileRunning({
      profileId: 'profile-1',
      isActive,
      launch: async (options) => {
        events.push(`launch:${options.profileId}`);
        await launch(options);
      },
    });

    expect(launched).toBe(true);
    expect(isActive).toHaveBeenCalledWith('profile-1');
    expect(launch).toHaveBeenCalledOnce();
    expect(events).toEqual(['launch:profile-1', 'launched']);
  });

  it('环境已运行时不重复启动', async () => {
    const launch = vi.fn(async () => undefined);

    const launched = await ensureProfileRunning({
      profileId: 'profile-1',
      isActive: () => true,
      launch,
    });

    expect(launched).toBe(false);
    expect(launch).not.toHaveBeenCalled();
  });
});
