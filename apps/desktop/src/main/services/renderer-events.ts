interface RendererEventWindow {
  isDestroyed(): boolean;
  webContents: {
    isDestroyed(): boolean;
    send(channel: string, payload: unknown): void;
  };
}

/** 窗口关闭与后台代理探测可能同时发生；已销毁的渲染进程不再接收状态事件。 */
export function sendRendererEvent(
  window: RendererEventWindow | null,
  channel: string,
  payload: unknown,
): void {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
  window.webContents.send(channel, payload);
}
