import { describe, expect, it, vi } from 'vitest';
import { withAutomaticSync } from '../src/main/handlers.js';

describe('配置变更后的自动同步触发', () => {
  it('仅在配置写入成功后通知，查询与失败操作不触发', async () => {
    const notify = vi.fn();
    const handlers = withAutomaticSync({
      'proxy:upsert': async (input: { id: string }) => ({ id: input.id }),
      'proxy:list': async () => [],
      'profile:delete': async () => { throw new Error('busy'); },
    }, notify);

    await expect(handlers['proxy:upsert']({ id: 'proxy-one' })).resolves.toEqual({ id: 'proxy-one' });
    expect(notify).toHaveBeenCalledTimes(1);
    await handlers['proxy:list']();
    expect(notify).toHaveBeenCalledTimes(1);
    await expect(handlers['profile:delete']('profile-one')).rejects.toThrow('busy');
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
