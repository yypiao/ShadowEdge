import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  LOCAL_BRIDGE_CHANNELS,
  ShadowEdgeError,
  isOriginAllowedForDaemon,
  parseAllowedConsoleOrigins,
  toErrorPayload,
  type DaemonWireMessage,
  type DaemonWireRequest,
  type LocalBridgeApi,
  type LocalBridgeChannel,
  type LocalBridgeEventName,
  type LocalBridgeEvents,
  type Logger,
} from '@shadowedge/core';
import { resolveDaemonPaths, type DaemonPaths } from './paths.js';

export type DaemonBridgeHandlers = {
  [C in LocalBridgeChannel]: (
    payload: Parameters<LocalBridgeApi[C]>[0],
  ) => Promise<Awaited<ReturnType<LocalBridgeApi[C]>>> | Awaited<ReturnType<LocalBridgeApi[C]>>;
};

export type DaemonEventSubscriber = (
  listener: <E extends LocalBridgeEventName>(event: E, payload: LocalBridgeEvents[E]) => void,
) => () => void;

export interface LocalDaemonServerOptions {
  dataDir?: string;
  paths?: DaemonPaths;
  bridgeHandlers: DaemonBridgeHandlers;
  subscribeBridgeEvent: DaemonEventSubscriber;
  allowedOrigins?: ReadonlySet<string>;
  bridgeVersion?: string;
  logger?: Logger;
  /** 当非 probe 的真实客户端连接数变化时触发（用于空闲自动退出守卫）。 */
  onClientsChange?: (count: number) => void;
}

const allowedChannels = new Set<string>(LOCAL_BRIDGE_CHANNELS);

function secureTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function ensureDaemonToken(tokenPath: string): string {
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return existing;
    }
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // ignore on windows
  }
  return token;
}

export function readDaemonToken(tokenPath: string): string | undefined {
  if (!existsSync(tokenPath)) return undefined;
  const value = readFileSync(tokenPath, 'utf8').trim();
  return /^[0-9a-f]{64}$/i.test(value) ? value : undefined;
}

/** 探测本地 Daemon Socket 是否已被健康实例占用。 */
export function probeDaemonSocket(
  socketPath: string,
  token: string,
  timeoutMs = 1500,
): Promise<{ alive: boolean; daemonPid?: number; bridgeVersion?: string }> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const done = (result: { alive: boolean; daemonPid?: number; bridgeVersion?: string }) => {
      if (settled) return;
      settled = true;
      timer && clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };

    const socket = createConnection(socketPath);
    const timer = setTimeout(() => done({ alive: false }), timeoutMs);
    let buf = '';

    socket.once('error', () => done({ alive: false }));
    socket.once('connect', () => {
      const hello: DaemonWireRequest = {
        kind: 'hello',
        token,
        clientId: 'probe',
      };
      socket.write(`${JSON.stringify(hello)}\n`);
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      try {
        const msg = JSON.parse(line) as DaemonWireMessage;
        if (msg.kind === 'hello_ack' && msg.ok) {
          done({ alive: true, daemonPid: msg.daemonPid, bridgeVersion: msg.bridgeVersion });
          return;
        }
      } catch {
        // invalid response
      }
      done({ alive: false });
    });
  });
}

function writeWire(socket: Socket, msg: DaemonWireMessage): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(`${JSON.stringify(msg)}\n`);
}

/**
 * 钧界无 Electron 本地守护服务（Unix Domain Socket / Named Pipe + 0600 令牌认证）。
 * 独立于浏览器标签页常驻，保证刷新或关闭控制台标签页不中断已运行店铺设备。
 */
export class LocalDaemonServer {
  readonly paths: DaemonPaths;
  readonly token: string;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly bridgeVersion: string;
  private server: Server | undefined;
  private readonly clients = new Set<Socket>();
  private readonly sessionClients = new Set<Socket>();
  private unsubscribeEvents: (() => void) | undefined;

  getClientCount(): number {
    return this.sessionClients.size;
  }

  constructor(private readonly options: LocalDaemonServerOptions) {
    this.paths = options.paths ?? resolveDaemonPaths(options.dataDir);
    this.token = ensureDaemonToken(this.paths.tokenPath);
    this.allowedOrigins =
      options.allowedOrigins ??
      parseAllowedConsoleOrigins(process.env.SHADOWEDGE_BRIDGE_ALLOWED_ORIGINS);
    this.bridgeVersion = options.bridgeVersion ?? '1.0.0';
  }

  async start(): Promise<{ socketPath: string; pid: number }> {
    mkdirSync(this.paths.dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.paths.socketPath), { recursive: true });

    if (process.platform !== 'win32' && existsSync(this.paths.socketPath)) {
      const existing = await probeDaemonSocket(this.paths.socketPath, this.token, 800);
      if (existing.alive) {
        throw new ShadowEdgeError(
          'E_PROFILE_BUSY',
          `本地守护进程已在运行（PID ${existing.daemonPid ?? 'unknown'}）`,
        );
      }
      rmSync(this.paths.socketPath, { force: true });
    }

    const server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(this.paths.socketPath, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });

    if (process.platform !== 'win32') {
      try {
        chmodSync(this.paths.socketPath, 0o600);
      } catch {
        // ignore chmod errors
      }
    }

    writeFileSync(this.paths.pidPath, `${process.pid}\n`, { mode: 0o600 });
    this.server = server;

    this.unsubscribeEvents = this.options.subscribeBridgeEvent((event, payload) => {
      const wire: DaemonWireMessage = { kind: 'event', event, payload };
      for (const client of this.clients) {
        writeWire(client, wire);
      }
    });

    this.options.logger?.info('JueJie Local Daemon 已监听', {
      socketPath: this.paths.socketPath,
      pid: process.pid,
    });
    return { socketPath: this.paths.socketPath, pid: process.pid };
  }

  async stop(): Promise<void> {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;

    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();
    this.sessionClients.clear();

    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    if (process.platform !== 'win32') {
      rmSync(this.paths.socketPath, { force: true });
    }
    rmSync(this.paths.pidPath, { force: true });
  }

  private handleConnection(socket: Socket): void {
    let authenticated = false;
    let buffer = '';

    const removeClient = () => {
      this.clients.delete(socket);
      if (this.sessionClients.delete(socket)) {
        this.options.onClientsChange?.(this.sessionClients.size);
      }
    };

    socket.on('close', removeClient);
    socket.on('error', removeClient);

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const rawLine = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!rawLine) continue;

        let req: DaemonWireRequest;
        try {
          req = JSON.parse(rawLine) as DaemonWireRequest;
        } catch {
          socket.destroy();
          return;
        }

        if (!authenticated) {
          if (req.kind !== 'hello' || typeof req.token !== 'string' || !secureTokenEqual(req.token, this.token)) {
            writeWire(socket, {
              kind: 'hello_ack',
              ok: false,
              error: toErrorPayload(
                new ShadowEdgeError('E_BRIDGE_ORIGIN_DENIED', '本地守护进程认证令牌无效'),
              ),
            });
            socket.end();
            return;
          }
          authenticated = true;
          this.clients.add(socket);
          if (req.clientId !== 'probe') {
            this.sessionClients.add(socket);
            this.options.onClientsChange?.(this.sessionClients.size);
          }
          writeWire(socket, {
            kind: 'hello_ack',
            ok: true,
            daemonPid: process.pid,
            bridgeVersion: this.bridgeVersion,
          });
          continue;
        }

        if (req.kind === 'ping') {
          writeWire(socket, { kind: 'pong', id: req.id });
          continue;
        }

        if (req.kind === 'invoke') {
          void this.dispatchInvoke(socket, req);
        }
      }
    });
  }

  private async dispatchInvoke(
    socket: Socket,
    req: Extract<DaemonWireRequest, { kind: 'invoke' }>,
  ): Promise<void> {
    if (!isOriginAllowedForDaemon(req.origin, this.allowedOrigins)) {
      writeWire(socket, {
        kind: 'response',
        id: req.id,
        ok: false,
        error: toErrorPayload(
          new ShadowEdgeError(
            'E_BRIDGE_ORIGIN_DENIED',
            `拒绝来自非白名单 Origin (${req.origin ?? 'unknown'}) 的 LocalBridge 调用`,
          ),
        ),
      });
      return;
    }

    if (!allowedChannels.has(req.channel)) {
      writeWire(socket, {
        kind: 'response',
        id: req.id,
        ok: false,
        error: toErrorPayload(
          new ShadowEdgeError('E_INTERNAL', `未注册的 LocalBridge 通道: ${String(req.channel)}`),
        ),
      });
      return;
    }

    const handler = this.options.bridgeHandlers[req.channel];
    try {
      const result = await (handler as (input: unknown) => Promise<unknown> | unknown)(req.payload);
      writeWire(socket, {
        kind: 'response',
        id: req.id,
        ok: true,
        result,
      });
    } catch (error) {
      this.options.logger?.error('LocalDaemon 调用失败', {
        channel: req.channel,
        error: String(error),
      });
      writeWire(socket, {
        kind: 'response',
        id: req.id,
        ok: false,
        error: toErrorPayload(error),
      });
    }
  }
}
