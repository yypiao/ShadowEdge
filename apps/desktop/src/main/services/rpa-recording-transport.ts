import type { BrowserContext, CDPSession, Page } from 'patchright';

export interface RecordingTransport {
  dispose(): Promise<void>;
}

/**
 * Patchright 会在 Page.close 后丢弃仍在分发的 exposeBinding 回调。
 * 直接订阅同一 binding 的 CDP 事件，保留关闭前最后一条操作的投递路径。
 */
export async function observeBindingCalls(
  context: BrowserContext,
  page: Page,
  bindingName: string,
  onPayload: (payload: unknown) => void,
): Promise<RecordingTransport> {
  const cdp: CDPSession = await context.newCDPSession(page);
  const onBindingCalled = (event: { name: string; payload: string }): void => {
    if (event.name !== bindingName) return;
    try {
      const payload: unknown = JSON.parse(event.payload);
      onPayload(payload);
    } catch {
      // 非 JSON 或已损坏的传输事件不能中断整次录制。
    }
  };
  cdp.on('Runtime.bindingCalled', onBindingCalled);
  try {
    await cdp.send('Runtime.enable');
  } catch (error) {
    cdp.off('Runtime.bindingCalled', onBindingCalled);
    await cdp.detach().catch(() => undefined);
    throw error;
  }
  return {
    dispose: async () => {
      cdp.off('Runtime.bindingCalled', onBindingCalled);
      await cdp.detach().catch(() => undefined);
    },
  };
}
