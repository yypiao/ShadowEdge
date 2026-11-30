#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktopRoot = join(root, 'apps/desktop');
const profileName = process.argv[2] || '英国POP';
const stateDir = join(tmpdir(), `shadowedge-open-latest-${process.getuid?.() ?? 'user'}`);
const stateFile = join(stateDir, 'state.json');
const logFile = join(stateDir, 'latest.log');
mkdirSync(stateDir, { recursive: true });

function run(command, args) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`命令失败（退出码 ${result.status ?? 'unknown'}）`);
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readState() {
  if (!existsSync(stateFile)) return {};
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

async function stopPrevious() {
  const state = readState();
  const electronPid = Number(state.electronPid);
  const browserPid = Number(state.browserPid);
  if (!isAlive(electronPid) && !isAlive(browserPid)) return;

  console.log('正在关闭上一次由脚本启动的实例…');
  if (isAlive(electronPid)) {
    try { process.kill(electronPid, 'SIGTERM'); } catch { /* 进程可能刚好退出。 */ }
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (isAlive(electronPid) || isAlive(browserPid))) {
    await delay(250);
  }
  for (const pid of [browserPid, electronPid]) {
    if (!isAlive(pid)) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* 进程可能刚好退出。 */ }
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法分配本地诊断端口');
  const { port } = address;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function waitForInspector(port, child) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Electron 提前退出（${child.exitCode}），日志：${logFile}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) return await response.json();
    } catch { /* Electron 尚未开始监听。 */ }
    await delay(300);
  }
  throw new Error(`等待 Electron 启动超时，日志：${logFile}`);
}

async function inspectorEvaluate(port, expression) {
  const targets = await waitForInspector(port, { exitCode: null });
  const target = targets.find((item) => item.type === 'node');
  if (!target) throw new Error('未找到 Electron 主进程诊断目标');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    ws.addEventListener('open', resolveOpen, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  try {
    return await new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => reject(new Error('主进程调用超时')), 180_000);
      ws.addEventListener('message', (event) => {
        const message = JSON.parse(String(event.data));
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message));
        else resolveCall(message.result);
      });
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true },
      }));
    });
  } finally {
    ws.close();
  }
}

function launchExpression(name) {
  const rendererExpression = `(async () => {
    if (!window.shadowedge?.api) return { ready: false };
    const profiles = await window.shadowedge.api['profile:list']();
    const profile = profiles.find((item) => item.name === ${JSON.stringify(name)});
    if (!profile) throw new Error('找不到环境：' + ${JSON.stringify(name)});
    const launched = await window.shadowedge.api['profile:launch']({ profileId: profile.id });
    return { ready: true, profileName: profile.name, launched };
  })()`;
  return `(async () => {
    const electron = process.getBuiltinModule('node:module')
      .createRequire(process.cwd() + '/package.json')('electron');
    const win = electron.BrowserWindow.getAllWindows()[0];
    if (!win) return { ready: false };
    return await win.webContents.executeJavaScript(${JSON.stringify(rendererExpression)}, true);
  })()`;
}

async function launchProfile(port) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const response = await inspectorEvaluate(port, launchExpression(profileName));
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    }
    const value = response.result?.value;
    if (value?.ready) return value;
    if (Date.now() >= deadline) throw new Error('等待桌面客户端初始化超时');
    await delay(500);
  }
}

async function closeInspector(port) {
  try {
    await inspectorEvaluate(port, `(() => {
      setTimeout(() => process.getBuiltinModule('node:inspector').close(), 100);
      return true;
    })()`);
  } catch { /* 启动失败时仍继续清理进程。 */ }
}

let electronChild;
let inspectorPort;
try {
  // 先构建再停止旧实例；编译失败时保留用户当前可用的浏览器。
  run('pnpm', ['build']);
  run('pnpm', ['--filter', '@shadowedge/desktop', 'build']);
  await stopPrevious();

  inspectorPort = await freePort();
  const requireDesktop = createRequire(join(desktopRoot, 'package.json'));
  const electronBinary = requireDesktop('electron');
  const logFd = openSync(logFile, 'a');
  electronChild = spawn(electronBinary, [`--inspect=127.0.0.1:${inspectorPort}`, '.'], {
    cwd: desktopRoot,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  closeSync(logFd);
  writeFileSync(stateFile, JSON.stringify({ electronPid: electronChild.pid, browserPid: null }));
  await waitForInspector(inspectorPort, electronChild);
  const { launched } = await launchProfile(inspectorPort);
  writeFileSync(stateFile, JSON.stringify({ electronPid: electronChild.pid, browserPid: launched.pid ?? null }));
  electronChild.unref();

  console.log(`\n已打开：${profileName}`);
  console.log(`浏览器 PID：${launched.pid ?? '未知'}；内核：${launched.kernelUsed ?? '未知'}`);
  console.log(`日志：${logFile}`);
} catch (error) {
  if (electronChild?.pid && isAlive(electronChild.pid)) {
    try { process.kill(-electronChild.pid, 'SIGTERM'); } catch { /* 清理失败时保留原错误。 */ }
  }
  console.error(`\n启动失败：${error instanceof Error ? error.message : String(error)}`);
  console.error(`日志：${logFile}`);
  process.exitCode = 1;
} finally {
  if (inspectorPort) await closeInspector(inspectorPort);
}
