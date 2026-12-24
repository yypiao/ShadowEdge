import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
// 沙箱化 preload 只能 require electron 本体，从子路径引入纯契约模块，
// 避免打包器把 core 里依赖 node:crypto 的部分一并卷入。
import type { IpcApi, IpcEventName, IpcEvents } from '@shadowedge/core/ipc';
import { IPC_CHANNELS, IPC_EVENTS } from '@shadowedge/core/ipc';
import type { JueJieBridge } from '@shadowedge/core/local-bridge';
import {
  LOCAL_BRIDGE_CHANNELS,
  LOCAL_BRIDGE_EVENTS,
  LOCAL_BRIDGE_IPC_PREFIX,
} from '@shadowedge/core/local-bridge';

type InvokeMap = Record<string, (payload?: unknown) => Promise<unknown>>;
type SubscribeMap = Record<string, (handler: (...args: unknown[]) => void) => () => void>;

const invokers: InvokeMap = {};
for (const channel of IPC_CHANNELS) {
  invokers[channel] = (payload?: unknown) => ipcRenderer.invoke(channel, payload);
}

const subscribers: SubscribeMap = {};
for (const event of IPC_EVENTS) {
  subscribers[event] = (handler) => {
    const listener = (_event: IpcRendererEvent, ...args: unknown[]) => {
      handler(args[0]);
    };
    ipcRenderer.on(event, listener);
    return () => {
      ipcRenderer.removeListener(event, listener);
    };
  };
}

export interface ShadowEdgeBridge {
  api: {
    [C in keyof IpcApi]: (
      payload: Parameters<IpcApi[C]>[0],
    ) => Promise<Awaited<ReturnType<IpcApi[C]>>>;
  };
  on: {
    [E in IpcEventName]: (handler: (payload: IpcEvents[E]) => void) => () => void;
  };
}

const bridge = {
  api: invokers,
  on: subscribers,
} as unknown as ShadowEdgeBridge;

const allowedBridgeChannels = new Set<string>(LOCAL_BRIDGE_CHANNELS);
const allowedBridgeEvents = new Set<string>(LOCAL_BRIDGE_EVENTS);

const juejieBridge: JueJieBridge = {
  invoke: (channel, ...args) => {
    if (!allowedBridgeChannels.has(channel)) {
      return Promise.reject(new Error(`禁止调用未注册的 LocalBridge 通道: ${channel}`));
    }
    return ipcRenderer.invoke(`${LOCAL_BRIDGE_IPC_PREFIX}${channel}`, args[0]);
  },
  subscribe: (event, handler) => {
    if (!allowedBridgeEvents.has(event)) {
      return () => undefined;
    }
    const ipcEvent = `${LOCAL_BRIDGE_IPC_PREFIX}${event}`;
    const listener = (_e: IpcRendererEvent, payload: unknown) => {
      handler(payload as never);
    };
    ipcRenderer.on(ipcEvent, listener);
    return () => {
      ipcRenderer.removeListener(ipcEvent, listener);
    };
  },
};

contextBridge.exposeInMainWorld('shadowedge', bridge);
contextBridge.exposeInMainWorld('juejieBridge', juejieBridge);
