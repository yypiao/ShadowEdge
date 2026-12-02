interface FocusableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
}

/** 返回是否聚焦了现存窗口；调用方可在窗口关闭后创建新窗口。 */
export function focusMainWindow(window: FocusableWindow | null): boolean {
  if (!window || window.isDestroyed()) return false;
  if (window.isMinimized()) window.restore();
  window.focus();
  return true;
}
