#!/usr/bin/env node
import { readFileSync, mkdirSync, writeFileSync, renameSync, rmSync, mkdtempSync } from 'node:fs';
import { createServer, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProxyHealth, openTunnel } from '../../packages/proxy/dist/index.js';
import { deriveGeoOverrides, generateFingerprint } from '../../packages/fingerprint/dist/index.js';
import { BrowserKernel, ChromiumCdpDriver } from '../../packages/kernel/dist/index.js';

const args = {};
for (let index = 2; index < process.argv.length; index += 1) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith('--') || !value || value.startsWith('--')) throw new Error(`无效参数: ${key}`);
  args[key.slice(2)] = value;
  index += 1;
}
const primaryId = args.primary ?? 't1';
const backupId = args.backup ?? 'os1';
const cycles = Number(args.cycles ?? 3);
if (!Number.isInteger(cycles) || cycles < 1 || cycles > 30) throw new Error('cycles 必须是 1..30');
const executablePath = args.executable ?? process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
if (!executablePath) throw new Error('必须提供 SHADOWEDGE_KERNEL_EXECUTABLE');
const outputPath = resolve(args.output ?? `experiments/probes/results/t62-real-restore-primary-${Date.now()}.json`);
const upstreamUrl = new URL(args.upstream ?? process.env.SHADOWEDGE_PROBE_UPSTREAM ?? 'http://127.0.0.1:7897');
if (upstreamUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(upstreamUrl.hostname)) {
  throw new Error('真实验收只允许回环 HTTP 中转');
}
const upstream = { protocol: 'http', host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 80) };
const secretPath = resolve(args['proxy-file'] ?? 'experiments/.secrets/test-proxies.json');
const secrets = JSON.parse(readFileSync(secretPath, 'utf8'));
const primarySecret = secrets.find((item) => item.id === primaryId);
const backupSecret = secrets.find((item) => item.id === backupId);
if (!primarySecret || !backupSecret) throw new Error('主备代理 ID 必须存在于 secrets 文件');
if (primaryId === backupId) throw new Error('主备代理不能相同');

const startedAt = new Date().toISOString();
const checks = [];
const check = (id, passed, details) => checks.push({ id, passed: Boolean(passed), details });
const skip = (id, reason) => checks.push({ id, skipped: true, reason });
const errorText = (error) => error instanceof Error ? error.message : String(error);
const root = mkdtempSync(join(tmpdir(), 'shadowedge-t51-real-'));
const adapters = [];
let kernel;
let report;

async function health(secret) {
  return checkProxyHealth({
    id: secret.id, orgId: 'local', label: secret.id,
    protocol: secret.protocol ?? 'socks5', host: secret.host, port: secret.port,
    username: secret.username, tags: [],
  }, secret.password, { upstream, timeoutMs: 30000, riskTimeoutMs: 5000 });
}

/** 测试专用故障注入点；真实流量仍经 secret 对应代理和系统本地中转。 */
async function startRealAdapter(secret, deniedHosts) {
  const sockets = new Set();
  const targets = [];
  const server = createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    let input = Buffer.alloc(0);
    const onData = (chunk) => {
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf('\r\n\r\n');
      if (end < 0) {
        if (input.length > 65536) client.destroy();
        return;
      }
      client.off('data', onData);
      void (async () => {
        let tunnel;
        try {
          const raw = input.subarray(0, end + 4).toString('latin1');
          const [method, authority] = raw.split('\r\n')[0].split(' ');
          if (method !== 'CONNECT' || !authority) throw new Error('仅支持 CONNECT');
          const url = new URL(`http://${authority}`);
          const host = url.hostname.replace(/^\[|\]$/g, '');
          const port = Number(url.port || 443);
          targets.push(`${host}:${port}`);
          if (deniedHosts.has(host)) {
            client.end('HTTP/1.1 503 Controlled primary failure\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            return;
          }
          tunnel = await openTunnel({
            protocol: secret.protocol ?? 'socks5', host: secret.host, port: secret.port,
            username: secret.username, password: secret.password,
          }, { host, port }, { upstream, timeoutMs: 45000 });
          sockets.add(tunnel);
          tunnel.once('close', () => sockets.delete(tunnel));
          client.once('close', () => tunnel.destroy());
          tunnel.once('error', () => client.destroy());
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
          const rest = input.subarray(end + 4);
          if (rest.length) tunnel.write(rest);
          client.pipe(tunnel).pipe(client);
        } catch {
          tunnel?.destroy();
          if (!client.destroyed) client.end('HTTP/1.1 502 Real adapter failure\r\nConnection: close\r\n\r\n');
        }
      })();
    };
    client.on('data', onData);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('故障注入点未能监听');
  const adapter = {
    port: address.port,
    targets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
  adapters.push(adapter);
  return adapter;
}

async function bannerText(page) {
  return page.evaluate(() => document.querySelector('[data-shadowedge-proxy-status]')?.shadowRoot?.textContent ?? '');
}

async function waitBackupPresentation(page, browserKernel, profileId, exitIp) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const text = await bannerText(page);
    const status = browserKernel.getProxyStatus(profileId);
    const nativeIp = status?.routes.find((route) => route.active === 'backup')?.backupExitIp;
    if (text.includes(exitIp)) return { mode: 'shadow-dom', exitIp };
    if (!text && nativeIp === exitIp) return { mode: 'native-infobar', exitIp };
    await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
  }
  return { mode: 'missing', exitIp };
}

async function webRtcSnapshot(context, page) {
  // Patchright page.evaluate 在隔离世界执行，不经过业务主世界的 WebRTC 防护；
  // 泄漏验收必须通过裸 CDP 在与网站脚本相同的主世界采集。
  const cdp = await context.newCDPSession(page);
  try {
    const result = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        const candidates = [];
        const sdpCandidates = [];
        try {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
          pc.createDataChannel('t62');
          pc.onicecandidate = (event) => {
            if (event.candidate?.candidate) candidates.push(event.candidate.candidate);
          };
          await pc.createOffer().then((offer) => pc.setLocalDescription(offer));
          await new Promise((resolveWait) => setTimeout(resolveWait, 4000));
          sdpCandidates.push(...(pc.localDescription?.sdp.match(/a=candidate:[^\\r\\n]+/g) ?? []));
          pc.close();
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error), candidates, sdpCandidates };
        }
        return { candidates, sdpCandidates };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '主世界 WebRTC 采集失败');
    return result.result.value;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

try {
  const [primaryHealth, backupHealth] = [await health(primarySecret), await health(backupSecret)];
  check('primary-real-health', primaryHealth.reachable && isIP(primaryHealth.exitIp ?? '') !== 0, {
    proxyId: primaryId, exitIp: primaryHealth.exitIp, countryCode: primaryHealth.geo?.countryCode,
  });
  check('backup-real-health', backupHealth.reachable && isIP(backupHealth.exitIp ?? '') !== 0, {
    proxyId: backupId, exitIp: backupHealth.exitIp, countryCode: backupHealth.geo?.countryCode,
  });

  const deniedPrimaryHosts = new Set(['api.ip.sb']);
  const primary = await startRealAdapter(primarySecret, deniedPrimaryHosts);
  const backup = await startRealAdapter(backupSecret, new Set());
  const profileId = 't62-real-restore-primary';
  const profile = {
    id: profileId, orgId: 'local', name: profileId, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({
      seed: profileId, platform: 'host', catalogVersion: '156.0.8078.91',
      overrides: deriveGeoOverrides({
        exitIp: primaryHealth.exitIp, countryCode: primaryHealth.geo?.countryCode,
        timezone: primaryHealth.geo?.timezone, latitude: primaryHealth.geo?.latitude,
        longitude: primaryHealth.geo?.longitude,
      }),
    }),
    proxyId: 'controlled-primary', backupProxyId: 'controlled-backup', proxyFailover: { enabled: true },
    ownerId: 'local', sharedWith: [],
    storage: { userDataDir: join(root, 'profile'), remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [], status: 'idle', createdAt: startedAt, updatedAt: startedAt,
  };
  const routes = new Map([
    ['controlled-primary', primary.port], ['controlled-backup', backup.port],
  ]);
  kernel = new BrowserKernel({
    drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
    resolveProxy: async (proxyId) => {
      const port = routes.get(proxyId);
      if (!port) throw new Error('未知受控代理 ID');
      return { protocol: 'http', host: '127.0.0.1', port };
    },
    resolveProxyExit: async () => health(backupSecret),
  });
  await kernel.launch(profile, { profileId, headless: false });
  const context = kernel.getAutomationContext(profileId);
  const page = context.pages()[0] ?? await context.newPage();
  let actualBackupIp;
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    await page.goto('https://httpbin.org/ip', {
      waitUntil: 'domcontentloaded', timeout: 60000,
    });
    const primaryBody = JSON.parse(await page.locator('body').innerText());
    primaryBody.query = primaryBody.origin?.split(',')[0].trim();
    if (cycle === 1) {
      check('primary-browser-exit', primaryBody.query === primaryHealth.exitIp, {
        actual: primaryBody.query, expected: primaryHealth.exitIp,
      });
      check('primary-banner-hidden', (await bannerText(page)) === '');
    }
    await page.goto('https://api.ip.sb/ip', { waitUntil: 'domcontentloaded', timeout: 60000 });
    actualBackupIp = (await page.locator('body').innerText()).trim();
    check(`backup-browser-exit-cycle-${cycle}`, actualBackupIp === backupHealth.exitIp, {
      actual: actualBackupIp, expected: backupHealth.exitIp, cycle,
    });
    if (cycle === 1) {
      check('backup-route-state', kernel.getProxyStatus(profileId)?.active === 'partial-backup');
    }
    if (cycle === 1) {
      const presentation = await waitBackupPresentation(page, kernel, profileId, actualBackupIp);
      check('backup-banner-real-ip', presentation.mode !== 'missing', presentation);
    }
  }
  check('backup-decision-pinned', primary.targets.filter((target) => target === 'api.ip.sb:443').length === 1
    && backup.targets.filter((target) => target === 'api.ip.sb:443').length >= 1, {
    primaryAttempts: primary.targets.filter((target) => target === 'api.ip.sb:443').length,
    backupConnections: backup.targets.filter((target) => target === 'api.ip.sb:443').length,
    cycles,
  });
  const backupConnectionsBeforeRestore = backup.targets.filter((target) => target === 'api.ip.sb:443').length;
  deniedPrimaryHosts.delete('api.ip.sb');
  const restoredHealth = await health(primarySecret);
  check('restore-requires-fresh-primary-health', restoredHealth.reachable && isIP(restoredHealth.exitIp ?? '') !== 0, {
    proxyId: primaryId, exitIp: restoredHealth.exitIp,
  });
  if (!restoredHealth.reachable) throw new Error('主代理实时复检失败，保持备用并停止切回验收');
  const restored = kernel.restorePrimaryProxy(profileId);
  check('manual-restored-route-state', restored.active === 'primary' && restored.routes.length === 0);
  // 原页面可能复用备用 keep-alive；新隔离上下文强制建立新连接，同时保留旧页面连接。
  const restoredContext = await context.browser().newContext();
  const restoredPage = restoredContext.pages()[0] ?? await restoredContext.newPage();
  await restoredPage.goto('https://api.ip.sb/ip', { waitUntil: 'domcontentloaded', timeout: 60000 });
  const actualRestoredIp = (await restoredPage.locator('body').innerText()).trim();
  check('new-connection-uses-real-primary-exit', actualRestoredIp === restoredHealth.exitIp, {
    actual: actualRestoredIp, expected: restoredHealth.exitIp,
  });
  check('original-backup-page-not-replayed', (await page.locator('body').innerText()).trim() === actualBackupIp);
  check('primary-received-post-restore-connection', primary.targets.filter((target) => target === 'api.ip.sb:443').length === 2);
  check('backup-received-no-replayed-request', backup.targets.filter((target) => target === 'api.ip.sb:443').length === backupConnectionsBeforeRestore);
  let nativeAfterRestore = await kernel.inspectNativeProxyStatus(profileId);
  if (nativeAfterRestore) {
    for (let attempt = 0; attempt < 50 && nativeAfterRestore.visibleCount !== 0; attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      nativeAfterRestore = await kernel.inspectNativeProxyStatus(profileId);
    }
    check('native-infobar-hidden-after-restore', nativeAfterRestore.visibleCount === 0, nativeAfterRestore);
  } else {
    await restoredPage.waitForFunction(() => !document.querySelector('[data-shadowedge-proxy-status]'), undefined, { timeout: 5000 });
    check('shadow-dom-hidden-after-restore', (await bannerText(restoredPage)) === '');
  }
  await restoredContext.close();

  check('domain-resolution-delegated', [...primary.targets, ...backup.targets].every((target) => {
    const host = target.replace(/^\[|\]$/g, '').split(':')[0];
    return isIP(host) === 0;
  }), { primaryTargets: primary.targets, backupTargets: backup.targets });

  const webRtc = await webRtcSnapshot(context, page);
  const candidateAddresses = [...new Set([...webRtc.candidates, ...webRtc.sdpCandidates]
    .map((candidate) => candidate.replace(/^a=/, '').split(/\s+/)[4]?.replace(/^\[|\]$/g, ''))
    .filter(Boolean))];
  const isPrivateAddress = (address) => {
    const normalized = address.toLowerCase();
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
    const ip = mapped ?? normalized;
    if (isIP(ip) === 4) {
      const parts = ip.split('.').map(Number);
      return parts[0] === 0 || parts[0] === 10 || parts[0] === 127
        || (parts[0] === 169 && parts[1] === 254)
        || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
        || (parts[0] === 192 && parts[1] === 168)
        || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
    }
    if (isIP(ip) === 6) {
      return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith('ff');
    }
    return true;
  };
  const publicCandidates = candidateAddresses.filter((ip) => !isPrivateAddress(ip) && ip !== actualBackupIp);
  check('webrtc-no-unexpected-public-ip', !webRtc.error && publicCandidates.length === 0, {
    candidates: webRtc.candidates, sdpCandidates: webRtc.sdpCandidates, candidateAddresses, publicCandidates,
  });
  skip('tiktok-content-and-account', '需要匹配地区的真实账号和人工样本；本探针不使用账号或绕过验证码');

  await kernel.close(profileId);
  check('kernel-status-reclaimed', kernel.getProxyStatus(profileId) === undefined);
} catch (error) {
  check('harness-execution', false, errorText(error));
} finally {
  await kernel?.closeAll().catch(() => undefined);
  for (const adapter of adapters) await adapter.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
  const failed = checks.filter((item) => !item.skipped && !item.passed);
  report = {
    format: 'shadowedge-t62-real-restore-primary', version: 1, startedAt, finishedAt: new Date().toISOString(),
    config: { primaryId, backupId, cycles, upstream: 'loopback', catalogVersion: '156.0.8078.91' },
    summary: { ok: failed.length === 0, passed: checks.filter((item) => item.passed).length,
      failed: failed.length, skipped: checks.filter((item) => item.skipped).length },
    checks,
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, outputPath);
}
console.log(JSON.stringify({ outputPath, ...report.summary }, null, 2));
if (!report.summary.ok) process.exitCode = 1;
