(() => {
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
  if (!ALLOWED_ORIGINS.has(window.location.origin)) return;
  if (window.juejieBridge) return;

  const PROTOCOL = 'juejie.bridge.v1';
  const ALLOWED_CHANNELS = new Set([
    'runtime:getCapabilities',
    'runtime:detectSystemProxy',
    'runtime:syncAuthSession',
    'runtime:clearAuthSession',
    'runtime:listActive',
    'profile:launch',
    'profile:launchMany',
    'profile:focus',
    'profile:close',
    'profile:closeMany',
    'profile:getProxyStatus',
    'profile:restorePrimaryProxy',
    'profile:checkProxyChain',
    'profile:healthCheck',
    'profile:listDownloads',
    'profile:openDownloadsFolder',
    'profile:showDownloadInFolder',
    'proxy:checkRoute',
    'proxy:checkDraft',
    'clashVerge:listNodes',
    'clashVerge:syncCloudProxy',
    'account:autofill',
    'passkey:register',
    'passkey:cancelRegistration',
    'rpa:run',
    'rpa:startRecording',
    'rpa:stopRecording',
    'rpa:cancel',
    'rpa:openArtifact',
    'kernel:getStatus',
    'kernelUpdate:getState',
    'kernelUpdate:check',
    'kernelUpdate:download',
    'kernelUpdate:installPending',
    'kernelUpdate:cancel',
    'migration:inspectLocal',
    'migration:uploadLocal',
  ]);

  const ALLOWED_EVENTS = new Set([
    'runtime:profileStatus',
    'runtime:proxyRouteChanged',
    'runtime:stateSyncChanged',
    'runtime:rpaProgress',
    'runtime:kernelUpdate',
    'runtime:sessionRevoked',
  ]);

  let seq = 0;
  const pending = new Map();
  const subscribers = new Map();

  function buildBridgeError(errPayload) {
    const message = (errPayload && errPayload.message) || '本地引擎调用失败';
    const err = new Error(message);
    if (errPayload && typeof errPayload.code === 'string') {
      err.code = errPayload.code;
    }
    if (errPayload && typeof errPayload.retryable === 'boolean') {
      err.retryable = errPayload.retryable;
    }
    return err;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.protocol !== PROTOCOL || data.direction !== 'to-page') return;

    if (data.kind === 'response') {
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      clearTimeout(waiter.timer);
      if (data.ok) {
        waiter.resolve(data.result);
      } else {
        waiter.reject(buildBridgeError(data.error));
      }
      return;
    }

    if (data.kind === 'event' && ALLOWED_EVENTS.has(data.event)) {
      const set = subscribers.get(data.event);
      if (!set) return;
      for (const handler of set) {
        try {
          handler(data.payload);
        } catch {
          // 隔离单个监听器异常，避免影响其他订阅者
        }
      }
    }
  });

  const bridge = Object.freeze({
    invoke(channel, payload) {
      if (!ALLOWED_CHANNELS.has(channel)) {
        return Promise.reject(new Error(`禁止调用未注册的 LocalBridge 通道: ${channel}`));
      }
      const id = `req_${Date.now()}_${++seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          const timeoutErr = new Error(`LocalBridge 调用超时: ${channel}`);
          timeoutErr.code = 'E_BRIDGE_UNAVAILABLE';
          reject(timeoutErr);
        }, 120_000);
        pending.set(id, { resolve, reject, timer });
        window.postMessage(
          {
            protocol: PROTOCOL,
            direction: 'to-ext',
            kind: 'invoke',
            id,
            channel,
            payload,
          },
          window.location.origin,
        );
      });
    },

    subscribe(event, handler) {
      if (!ALLOWED_EVENTS.has(event) || typeof handler !== 'function') {
        return () => undefined;
      }
      let set = subscribers.get(event);
      if (!set) {
        set = new Set();
        subscribers.set(event, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
  });

  Object.defineProperty(window, 'juejieBridge', {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  window.dispatchEvent(new CustomEvent('juejie:bridge-ready'));
})();
