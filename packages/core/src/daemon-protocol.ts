import type { ErrorPayload } from './errors.js';
import type { LocalBridgeChannel, LocalBridgeEventName } from './local-bridge.js';

/** Chrome/Chromium Native Messaging Host 注册名，需与 manifest.json 一致。 */
export const JUEJIE_NATIVE_HOST_NAME = 'com.juejie.local_daemon';

/**
 * 钧界官方内置扩展的确定性 ID 与 SPKI 公钥（Base64）。
 * Chromium 依据 manifest.json 中的 `key` 派生固定扩展 ID，
 * 确保 Native Messaging manifest 的 allowed_origins 跨机器严格一致。
 */
export const JUEJIE_OFFICIAL_EXTENSION_ID = 'kcnikbclcbihceghmnfeonjagbfnnmnh';

export const JUEJIE_OFFICIAL_EXTENSION_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAo5nBitbZAuPMMYdo6ihIfPZwanZba/ttSD0oPmWg2JKMRWR/pSnapHYmu8HGXs38kPfvIkRCt3dXDXctnMpO7lGuRddkPQ3a2XixJu/6lYKYGDX3AOx15pPVvpHfvVNQ435GOpOdT7mQqxVYxY3RWyvIZ5kH27jTEpUzZH+fEtGgLUCwazO8BaJDGDdtzQjJy7JTS+4lZ35y2d0wxIgWqJTj2rKqY4bPPzqaVPNiWRfK4X3Nroo0WaQGx/v8Hb/uqIuoXJ6lQFJVaVL9af7jXsHoojKo7eDFEdrPmjlXL4mfqEipopmGoN+6+c9TdZ2vIc2N/qHjthSERfPlEFd1vQIDAQAB';

/** 页面 MAIN world 与扩展 ISOLATED world 间 postMessage 协议标识。 */
export const JUEJIE_BRIDGE_WINDOW_PROTOCOL = 'juejie.bridge.v1';

/** 单帧上限 16 MiB（远超常规 Bridge 调用，同时阻止畸形帧导致 OOM）。 */
export const MAX_NATIVE_MESSAGE_BYTES = 16 * 1024 * 1024;

export const DEFAULT_CONSOLE_ALLOWED_ORIGINS: readonly string[] = [
  'https://b.lankun.xyz',
  'https://br.lankun.xyz',
  'https://app.juejie.app',
  'http://127.0.0.1:5180',
  'http://localhost:5180',
  'http://127.0.0.1:5178',
  'http://localhost:5178',
];

export type DaemonWireRequest =
  | {
      kind: 'hello';
      token: string;
      clientId: string;
      origin?: string;
    }
  | {
      kind: 'invoke';
      id: string;
      channel: LocalBridgeChannel;
      payload?: unknown;
      origin?: string;
    }
  | {
      kind: 'ping';
      id: string;
    };

export type DaemonWireMessage =
  | {
      kind: 'hello_ack';
      ok: true;
      daemonPid: number;
      bridgeVersion: string;
    }
  | {
      kind: 'hello_ack';
      ok: false;
      error: ErrorPayload;
    }
  | {
      kind: 'response';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      kind: 'response';
      id: string;
      ok: false;
      error: ErrorPayload;
    }
  | {
      kind: 'event';
      event: LocalBridgeEventName;
      payload: unknown;
    }
  | {
      kind: 'pong';
      id: string;
    };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 编码为 Chrome Native Messaging 标准 4 字节小端长度前缀 + UTF-8 JSON。 */
export function encodeNativeMessage(message: unknown): Uint8Array {
  const body = textEncoder.encode(JSON.stringify(message));
  if (body.byteLength > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(`Native message exceeds limit (${body.byteLength} bytes)`);
  }
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer, frame.byteOffset, 4).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
}

/** 流式解码 Chrome Native Messaging 4 字节小端长度前缀帧。 */
export class NativeMessageDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  constructor(private readonly maxBytes = MAX_NATIVE_MESSAGE_BYTES) {}

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength === 0) return [];
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const messages: unknown[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= 4) {
      const length = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        4,
      ).getUint32(0, true);

      if (length === 0 || length > this.maxBytes) {
        this.buffer = new Uint8Array(0);
        throw new Error(`Invalid native message frame length: ${length}`);
      }
      if (this.buffer.byteLength - offset - 4 < length) {
        break;
      }
      const payloadBytes = this.buffer.subarray(offset + 4, offset + 4 + length);
      const raw = textDecoder.decode(payloadBytes);
      messages.push(JSON.parse(raw));
      offset += 4 + length;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return messages;
  }
}

/**
 * 解析并规范化允许接入 LocalBridge 的控制台 Origin 集合。
 * 生产仅放行 HTTPS；开发期允许回环或显式配置的局域网/Tailscale Origin。
 */
export function parseAllowedConsoleOrigins(raw?: string): Set<string> {
  const origins = new Set<string>(DEFAULT_CONSOLE_ALLOWED_ORIGINS);
  if (!raw) return origins;
  for (const item of raw.split(',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
      if (url.origin && url.origin !== 'null') {
        origins.add(url.origin);
      }
    } catch {
      // 忽略无效条目，避免单个坏配置阻塞本地引擎启动。
    }
  }
  return origins;
}

export function isOriginAllowedForDaemon(
  origin: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (!parsed.origin || parsed.origin === 'null') return false;
    return allowedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}
