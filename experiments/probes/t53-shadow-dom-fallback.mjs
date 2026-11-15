#!/usr/bin/env node
import { createServer, connect } from 'node:net';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from '../../packages/kernel/node_modules/patchright/index.mjs';
import { generateFingerprint } from '../../packages/fingerprint/dist/index.js';
import { BrowserKernel, ChromiumCdpDriver } from '../../packages/kernel/dist/index.js';

const outputPath = resolve('experiments/probes/results/t53-shadow-dom-fallback.json');
const root = mkdtempSync(join(tmpdir(), 'shadowedge-t53-fallback-'));
const startedAt = new Date().toISOString();
const checks = [];
const check = (id, passed, details) => checks.push({ id, passed: Boolean(passed), details });
const sockets = new Set();
const servers = [];
const track = (server) => {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  servers.push(server);
  return server;
};
const listen = (server) => new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const port = (server) => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('服务尚未监听');
  return address.port;
};

function controlledProxy(denyVideo, target) {
  const server = track(createServer((client) => {
    let input = '';
    const onData = (chunk) => {
      input += chunk.toString('latin1');
      if (!input.includes('\r\n\r\n')) return;
      client.off('data', onData);
      const authority = input.split(' ')[1] ?? '';
      if (denyVideo && authority.startsWith('video.test:')) {
        client.end('HTTP/1.1 503 Controlled failure\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = connect(port(target), '127.0.0.1');
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      upstream.once('error', () => client.destroy());
    };
    client.on('data', onData);
  }));
  return server;
}

let kernel;
try {
  const web = track(createServer((socket) => {
    let input = '';
    socket.on('data', (chunk) => {
      input += chunk.toString('latin1');
      if (!input.includes('\r\n\r\n')) return;
      const host = input.match(/\r\nHost:\s*([^\r\n]+)/i)?.[1] ?? 'unknown';
      const body = `<!doctype html><title>${host}</title><main>${host}</main>`;
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  }));
  await listen(web);
  const primary = controlledProxy(true, web);
  const backup = controlledProxy(false, web);
  await Promise.all([listen(primary), listen(backup)]);
  const profileId = 't53-fallback';
  const now = new Date().toISOString();
  const profile = {
    id: profileId, orgId: 'local', name: profileId, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: profileId, platform: 'host', catalogVersion: '156.0.8078.91' }),
    proxyId: 'primary', backupProxyId: 'backup', proxyFailover: { enabled: true },
    ownerId: 'local', sharedWith: [],
    storage: { userDataDir: join(root, 'profile'), remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
  };
  kernel = new BrowserKernel({
    drivers: [new ChromiumCdpDriver({ executablePath: chromium.executablePath(), fallbackToPatchright: false })],
    resolveProxy: async (proxyId) => ({
      protocol: 'http', host: '127.0.0.1', port: proxyId === 'primary' ? port(primary) : port(backup),
    }),
    resolveProxyExit: async () => ({
      proxyId: 'backup', reachable: true, checkedAt: new Date().toISOString(), exitIp: '198.51.100.99',
    }),
  });
  await kernel.launch(profile, { profileId });
  const context = kernel.getAutomationContext(profileId);
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(`http://video.test:${port(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('[data-shadowedge-proxy-status]')
    ?.shadowRoot?.textContent?.includes('198.51.100.99'), undefined, { timeout: 10000 });
  check('old-kernel-fallback-shows-verified-ip', true);
  check('network-failover-still-active', kernel.getProxyStatus(profileId)?.active === 'partial-backup');
  await page.goto(`http://seller.test:${port(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  check('fallback-survives-navigation', await page.evaluate(() =>
    document.querySelector('[data-shadowedge-proxy-status]')?.shadowRoot?.textContent?.includes('198.51.100.99') ?? false));
  const newTab = await context.newPage();
  await newTab.goto(`http://seller.test:${port(web)}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await newTab.waitForFunction(() => document.querySelector('[data-shadowedge-proxy-status]')
    ?.shadowRoot?.textContent?.includes('198.51.100.99'), undefined, { timeout: 5000 });
  kernel.restorePrimaryProxy(profileId);
  await page.waitForFunction(() => !document.querySelector('[data-shadowedge-proxy-status]'), undefined, { timeout: 5000 });
  await newTab.waitForFunction(() => !document.querySelector('[data-shadowedge-proxy-status]'), undefined, { timeout: 5000 });
  check('fallback-restore-hides-existing-tabs', kernel.getProxyStatus(profileId)?.active === 'primary');
  check('fallback-new-tab-inherits-status', true);
} catch (error) {
  check('harness-execution', false, error instanceof Error ? error.message : String(error));
} finally {
  await kernel?.closeAll().catch(() => undefined);
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise((resolveClose) => server.close(resolveClose))));
  rmSync(root, { recursive: true, force: true });
  const report = {
    startedAt, finishedAt: new Date().toISOString(), checks,
    summary: { ok: checks.every((item) => item.passed), passed: checks.filter((item) => item.passed).length },
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, outputPath);
  console.log(JSON.stringify(report.summary));
  if (!report.summary.ok) process.exitCode = 1;
}
