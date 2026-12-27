const NATIVE_HOST_NAME = 'com.juejie.local_daemon';

const ALLOWED_ORIGINS = new Set([
  'https://b.lankun.xyz',
  'https://br.lankun.xyz',
  'https://app.juejie.app',
  'http://127.0.0.1:5180',
  'http://localhost:5180',
  'http://127.0.0.1:5178',
  'http://localhost:5178',
  'http://192.168.50.118:5178',
  'http://100.75.34.67:5178',
]);

let tabCounter = 0;
let nativePort = null;
let keepaliveTimer = null;

/** tabId -> { port, origin } */
const tabPorts = new Map();
/** wireId -> { tabId, clientReqId } */
const pendingRequests = new Map();

function stopKeepalive() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function startKeepalive() {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    if (tabPorts.size === 0) {
      stopKeepalive();
      return;
    }
    if (nativePort) {
      try {
        nativePort.postMessage({ kind: 'ping', id: `ka_${Date.now()}` });
      } catch {
        // disconnect listener will clean up
      }
    }
  }, 25_000);
}

function rejectAllPending(reason) {
  for (const [wireId, entry] of pendingRequests) {
    pendingRequests.delete(wireId);
    const tab = tabPorts.get(entry.tabId);
    if (!tab) continue;
    try {
      tab.port.postMessage({
        kind: 'response',
        id: entry.clientReqId,
        ok: false,
        error: {
          code: 'E_BRIDGE_UNAVAILABLE',
          message: reason,
          retryable: true,
        },
      });
    } catch {
      // tab already closed
    }
  }
}

function ensureNativePort() {
  if (nativePort) return nativePort;
  const host = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  nativePort = host;
  startKeepalive();

  host.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'pong') return;

    if (msg.kind === 'response' && typeof msg.id === 'string') {
      const entry = pendingRequests.get(msg.id);
      if (!entry) return;
      pendingRequests.delete(msg.id);
      const tab = tabPorts.get(entry.tabId);
      if (!tab) return;
      try {
        tab.port.postMessage({
          kind: 'response',
          id: entry.clientReqId,
          ok: msg.ok,
          result: msg.result,
          error: msg.error,
        });
      } catch {
        // tab closed while awaiting response
      }
      return;
    }

    if (msg.kind === 'event') {
      for (const tab of tabPorts.values()) {
        try {
          tab.port.postMessage({
            kind: 'event',
            event: msg.event,
            payload: msg.payload,
          });
        } catch {
          // ignore closed tab
        }
      }
    }
  });

  host.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message || 'JueJie Local Daemon 连接已断开';
    if (nativePort === host) {
      nativePort = null;
    }
    stopKeepalive();
    rejectAllPending(errMsg);
  });

  return host;
}

function resolveSenderOrigin(sender) {
  if (sender && typeof sender.origin === 'string' && sender.origin && sender.origin !== 'null') {
    return sender.origin;
  }
  const candidateUrl = (sender && sender.url) || (sender && sender.tab && sender.tab.url) || '';
  if (candidateUrl) {
    try {
      return new URL(candidateUrl).origin;
    } catch {
      return '';
    }
  }
  return '';
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'juejie-console') {
    port.disconnect();
    return;
  }

  const origin = resolveSenderOrigin(port.sender);
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    port.disconnect();
    return;
  }

  const tabId = `t${++tabCounter}`;
  tabPorts.set(tabId, { port, origin });

  try {
    ensureNativePort();
  } catch {
    // will retry on first invoke
  }

  port.onMessage.addListener((msg) => {
    if (!msg || msg.kind !== 'invoke' || typeof msg.id !== 'string') return;
    const wireId = `${tabId}:${msg.id}`;
    try {
      const host = ensureNativePort();
      pendingRequests.set(wireId, { tabId, clientReqId: msg.id });
      host.postMessage({
        kind: 'invoke',
        id: wireId,
        channel: msg.channel,
        payload: msg.payload,
        origin,
      });
    } catch (err) {
      pendingRequests.delete(wireId);
      port.postMessage({
        kind: 'response',
        id: msg.id,
        ok: false,
        error: {
          code: 'E_BRIDGE_UNAVAILABLE',
          message: err instanceof Error ? err.message : '无法拉起 JueJie Local Daemon',
          retryable: true,
        },
      });
    }
  });

  port.onDisconnect.addListener(() => {
    tabPorts.delete(tabId);
    for (const [wireId, entry] of pendingRequests) {
      if (entry.tabId === tabId) pendingRequests.delete(wireId);
    }
    if (tabPorts.size === 0) {
      stopKeepalive();
    }
  });
});
