import { describe, expect, it, vi } from 'vitest';
import { openStartupPages } from '../src/main/services/profile-state.js';

class FakePage {
  readonly calls: Array<[string, { waitUntil: 'domcontentloaded'; timeout: number }]> = [];
  private currentUrl = 'about:blank';
  constructor(private readonly gate: Promise<void>) {}
  url(): string { return this.currentUrl; }
  async goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<void> {
    this.calls.push([url, options]);
    await this.gate;
    this.currentUrl = url;
  }
}

describe('启动标签页恢复', () => {
  it('保持标签页创建顺序并并行等待导航，使用启动等待上限', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const initial = new FakePage(gate);
    const created = [initial];
    const pending = openStartupPages({
      pages: () => created,
      newPage: async () => {
        const page = new FakePage(gate);
        created.push(page);
        return page;
      },
    }, ['https://one.example', 'https://two.example', 'https://three.example'], { timeoutMs: 10000 });

    await vi.waitFor(() => {
      expect(created).toHaveLength(3);
      expect(created.every((page) => page.calls.length === 1)).toBe(true);
    });
    expect(initial.calls[0]).toEqual(['https://one.example', { waitUntil: 'domcontentloaded', timeout: 10000 }]);
    release();
    await expect(pending).resolves.toEqual([]);
    expect(created.map((page) => page.url())).toEqual([
      'https://one.example', 'https://two.example', 'https://three.example',
    ]);
  });
});
