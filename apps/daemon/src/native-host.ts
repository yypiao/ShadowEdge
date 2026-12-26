import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  NativeMessageDecoder,
  encodeNativeMessage,
  type DaemonWireMessage,
  type DaemonWireRequest,
} from '@shadowedge/core/daemon-protocol';
import { readDaemonToken } from './daemon-server.js';
import { resolveDaemonDataDir, resolveDaemonPaths } from './paths.js';

/**
 * Chrome Native Messaging Host（极薄零状态转发器）。
 * 协议：stdin/stdout 使用 4 字节小端长度前缀 + UTF-8 JSON；
 * 后端通过 0600 本地 Unix Socket 连接常驻单例 JueJie Local Daemon，
 * 保证控制台刷新、多标签页并发或 MV3 Service Worker 休眠重连时，已运行店铺零中断。
 */

function writeNativeStdout(message: unknown): void {
  const frame = encodeNativeMessage(message);
  process.stdout.write(frame);
}

function logStderr(msg: string): void {
  process.stderr.write(`[juejie-native-host] ${msg}\n`);
}

function spawnDetachedDaemon(daemonScript: string, logPath: string): void {
  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'a');
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: process.env,
  });
  closeSync(logFd);
  child.unref();
}

function connectOnce(socketPath: string, token: string): Promise<Socket> {
  return new Promise((resolveSocket, rejectSocket) => {
    const socket = createConnection(socketPath);
    let handshakeDone = false;
    let buf = '';

    const onError = (err: Error) => {
      if (!handshakeDone) rejectSocket(err);
    };
    socket.once('error', onError);

    socket.once('connect', () => {
      const hello: DaemonWireRequest = {
        kind: 'hello',
        token,
        clientId: `native-host-${randomUUID().slice(0, 8)}`,
      };
      socket.write(`${JSON.stringify(hello)}\n`);
    });

    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      const remainder = buf.slice(nl + 1);
      socket.off('data', onData);
      socket.off('error', onError);
      try {
        const ack = JSON.parse(line) as DaemonWireMessage;
        if (ack.kind === 'hello_ack' && ack.ok) {
          handshakeDone = true;
          if (remainder.length > 0) {
            socket.unshift(Buffer.from(remainder, 'utf8'));
          }
          resolveSocket(socket);
          return;
        }
        socket.destroy();
        rejectSocket(new Error('Daemon rejected authentication handshake'));
      } catch (err) {
        socket.destroy();
        rejectSocket(err instanceof Error ? err : new Error(String(err)));
      }
    };
    socket.on('data', onData);
  });
}

async function connectToDaemon(): Promise<Socket> {
  const dataDir = resolveDaemonDataDir(process.env);
  const paths = resolveDaemonPaths(dataDir);
  const autoStart = process.env.JUEJIE_DAEMON_AUTOSTART !== '0';
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const daemonEntry = process.env.JUEJIE_DAEMON_ENTRY || join(currentDir, 'index.js');

  let spawned = false;
  const deadline = Date.now() + 8_000;

  for (;;) {
    const token = readDaemonToken(paths.tokenPath);
    if (token) {
      try {
        return await connectOnce(paths.socketPath, token);
      } catch {
        // daemon may still be booting
      }
    }

    if (!spawned && autoStart && existsSync(daemonEntry)) {
      spawned = true;
      logStderr(`Daemon 未运行，自动拉起 ${daemonEntry}`);
      spawnDetachedDaemon(daemonEntry, paths.logPath);
    }

    if (Date.now() >= deadline) {
      throw new Error(`连接 JueJie Local Daemon 超时（${paths.socketPath}）`);
    }
    await delay(150);
  }
}

export async function runNativeHost(): Promise<void> {
  const socket = await connectToDaemon();
  const decoder = new NativeMessageDecoder();
  let socketBuffer = '';

  socket.on('data', (chunk: Buffer) => {
    socketBuffer += chunk.toString('utf8');
    for (;;) {
      const nl = socketBuffer.indexOf('\n');
      if (nl < 0) break;
      const line = socketBuffer.slice(0, nl).trim();
      socketBuffer = socketBuffer.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as DaemonWireMessage;
        writeNativeStdout(msg);
      } catch (err) {
        logStderr(`解析 Daemon 消息失败: ${String(err)}`);
      }
    }
  });

  socket.on('close', () => {
    process.exit(0);
  });
  socket.on('error', (err) => {
    logStderr(`Daemon Socket 异常: ${err.message}`);
    process.exit(1);
  });

  process.stdin.on('data', (chunk: Buffer) => {
    try {
      const messages = decoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      for (const msg of messages) {
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify(msg)}\n`);
        }
      }
    } catch (err) {
      logStderr(`解码 Chrome Native 消息失败: ${String(err)}`);
      socket.destroy();
      process.exit(1);
    }
  });

  process.stdin.on('end', () => {
    socket.end();
    process.exit(0);
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void runNativeHost().catch((err) => {
    logStderr(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
