import { describe, expect, it, vi } from 'vitest';
import { sendRendererEvent } from '../src/main/services/renderer-events.js';

function windowFixture(destroyed: boolean, contentsDestroyed: boolean) {
  const send = vi.fn();
  return {
    window: {
      isDestroyed: () => destroyed,
      webContents: { isDestroyed: () => contentsDestroyed, send },
    },
    send,
  };
}

describe('渲染进程事件发送', () => {
  it('窗口或 WebContents 已销毁时静默丢弃后台事件', () => {
    const destroyed = windowFixture(true, false);
    const contentsDestroyed = windowFixture(false, true);
    expect(() => {
      sendRendererEvent(null, 'proxy:health', {});
      sendRendererEvent(destroyed.window, 'proxy:health', {});
      sendRendererEvent(contentsDestroyed.window, 'proxy:health', {});
    }).not.toThrow();
    expect(destroyed.send).not.toHaveBeenCalled();
    expect(contentsDestroyed.send).not.toHaveBeenCalled();
  });

  it('窗口存活时保留原有事件与负载', () => {
    const live = windowFixture(false, false);
    const payload = { reachable: true };
    sendRendererEvent(live.window, 'proxy:health', payload);
    expect(live.send).toHaveBeenCalledWith('proxy:health', payload);
  });
});
