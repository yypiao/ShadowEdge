(() => {
  if (window.__juejieContentBridgeInstalled) return;
  window.__juejieContentBridgeInstalled = true;
  const PROTOCOL = 'juejie.bridge.v1';
  let port = null;
  const inflightIds = new Set();

  function postToPage(message) {
    window.postMessage(
      {
        protocol: PROTOCOL,
        direction: 'to-page',
        ...message,
      },
      window.location.origin,
    );
  }

  function ensurePort() {
    if (port) return port;
    const nextPort = chrome.runtime.connect({ name: 'juejie-console' });
    port = nextPort;

    nextPort.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'response') {
        inflightIds.delete(msg.id);
        postToPage(msg);
      } else if (msg.kind === 'event') {
        postToPage(msg);
      }
    });

    nextPort.onDisconnect.addListener(() => {
      if (port === nextPort) port = null;
      for (const id of inflightIds) {
        postToPage({
          kind: 'response',
          id,
          ok: false,
          error: {
            code: 'E_BRIDGE_UNAVAILABLE',
            message: '与本地引擎的连接已断开，请重试',
            retryable: true,
          },
        });
      }
      inflightIds.clear();
    });

    return nextPort;
  }

  // 提前建立端口以便立即接收运行态事件推送。
  try {
    ensurePort();
  } catch {
    // 后台服务唤醒失败时在首次调用再重试
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.protocol !== PROTOCOL || data.direction !== 'to-ext') return;
    if (data.kind !== 'invoke') return;

    try {
      const activePort = ensurePort();
      inflightIds.add(data.id);
      activePort.postMessage({
        kind: 'invoke',
        id: data.id,
        channel: data.channel,
        payload: data.payload,
      });
    } catch (err) {
      inflightIds.delete(data.id);
      postToPage({
        kind: 'response',
        id: data.id,
        ok: false,
        error: {
          code: 'E_BRIDGE_UNAVAILABLE',
          message: err instanceof Error ? err.message : '无法连接到本地守护进程',
          retryable: true,
        },
      });
    }
  });
})();
