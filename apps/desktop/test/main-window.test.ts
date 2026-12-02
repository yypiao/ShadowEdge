import { describe, expect, it, vi } from 'vitest';
import { focusMainWindow } from '../src/main/services/main-window.js';

function windowFixture(destroyed = false, minimized = false) {
  return {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: vi.fn(),
    focus: vi.fn(),
  };
}

describe('主窗口聚焦', () => {
  it('窗口销毁后不再读取窗口状态，并通知调用方创建新窗口', () => {
    const destroyed = windowFixture(true);
    expect(focusMainWindow(destroyed)).toBe(false);
    expect(destroyed.restore).not.toHaveBeenCalled();
    expect(destroyed.focus).not.toHaveBeenCalled();
  });

  it('没有现存窗口时通知调用方创建新窗口', () => {
    expect(focusMainWindow(null)).toBe(false);
  });

  it('最小化窗口先还原再聚焦', () => {
    const minimized = windowFixture(false, true);
    expect(focusMainWindow(minimized)).toBe(true);
    expect(minimized.restore).toHaveBeenCalledOnce();
    expect(minimized.focus).toHaveBeenCalledOnce();
  });

  it('正常窗口直接聚焦', () => {
    const visible = windowFixture();
    expect(focusMainWindow(visible)).toBe(true);
    expect(visible.restore).not.toHaveBeenCalled();
    expect(visible.focus).toHaveBeenCalledOnce();
  });
});
