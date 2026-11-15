#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { startFailoverRelay } from '../../packages/proxy/dist/index.js';

const outputPath = resolve('experiments/probes/results/t60-real-preflight.json');
const secrets = JSON.parse(readFileSync('experiments/.secrets/test-proxies.json', 'utf8'));
const primary = secrets.find((item) => item.id === 't3');
const backup = secrets.find((item) => item.id === 'os1');
if (!primary || !backup) throw new Error('真实预检要求 secrets 中存在 t3 和 os1');
const upstream = { protocol: 'http', host: '127.0.0.1', port: 7897 };
const route = (secret) => ({
  protocol: secret.protocol ?? 'socks5', host: secret.host, port: secret.port,
  username: secret.username, password: secret.password,
});
const relay = await startFailoverRelay(route(primary), {
  profileId: 't60-real-preflight', primaryProxyId: 't3', backupProxyId: 'os1', upstream,
  backup: { proxy: route(backup), upstream }, timeoutMs: 20000,
});
const targets = [
  { host: 'open-ttp2.tiktokv.eu', port: 443, scheme: 'https', path: '/ApplyUploadInner' },
  { host: 'mssdk-sg.tiktok.com', port: 443, scheme: 'https', path: '/web/common' },
  { host: 'mcs-va-useast2a.tiktokv.com', port: 443, scheme: 'https', path: '/' },
];
try {
  const startedAt = new Date().toISOString();
  const results = await Promise.all(targets.map(async ({ path, ...target }) => {
    try {
      await relay.preflightTarget(target, path);
      return { host: target.host, ok: true };
    } catch (error) {
      return { host: target.host, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    adapterVersion: '2026-11-11.1',
    credentialsIncluded: false,
    requestBodyIncluded: false,
    results,
    status: relay.getStatus(),
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, outputPath);
  console.log(JSON.stringify({ results, routes: report.status.routes }, null, 2));
  if (results.some((result) => !result.ok)) process.exitCode = 1;
} finally {
  await relay.close();
}
