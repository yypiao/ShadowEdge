#!/usr/bin/env node
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateFingerprint } from '../../packages/fingerprint/dist/index.js';
import { ChromiumCdpDriver } from '../../packages/kernel/dist/index.js';

const executablePath = process.argv[2] ?? process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
if (!executablePath) throw new Error('必须提供自研 Chromium 可执行文件路径');
const outputDir = resolve('experiments/probes/results/t53-native-infobar');
rmSync(outputDir, { recursive: true, force: true });
mkdirSync(outputDir, { recursive: true });
const outputPath = join(outputDir, 'report.json');
const root = mkdtempSync(join(tmpdir(), 'shadowedge-t53-native-'));
const startedAt = new Date().toISOString();
const checks = [];
const check = (id, passed, details) => checks.push({ id, passed: Boolean(passed), details });
const errorText = (error) => error instanceof Error ? error.message : String(error);
const instances = [];

function profile(id) {
  const userDataDir = join(root, id);
  mkdirSync(userDataDir, { recursive: true });
  return {
    id, orgId: 'local', name: id, kernel: 'chromium-patched',
    fingerprint: generateFingerprint({ seed: id, platform: 'host', catalogVersion: '156.0.8078.91' }),
    ownerId: 'local', sharedWith: [],
    storage: { userDataDir, remoteRevision: 0, syncMode: 'local-only' },
    startupUrls: [], status: 'idle', createdAt: startedAt, updatedAt: startedAt,
  };
}

function status(profileId, active, backupExitStatus, exitIp) {
  const changedAt = new Date().toISOString();
  return {
    profileId, active, primaryProxyId: 'primary', backupProxyId: 'backup', backupExitStatus,
    switchedHostCount: active === 'partial-backup' ? 1 : 0,
    routes: [{
      profileId, scope: active === 'backup' ? 'profile' : 'host', host: active === 'backup' ? undefined : 'video.test',
      active: active === 'primary' ? 'primary' : active === 'unavailable' ? 'unavailable' : 'backup',
      backupProxyId: 'backup', changedAt, pinnedForSession: true,
      backupExitIp: exitIp, backupExitIpCheckedAt: exitIp ? changedAt : undefined,
    }],
  };
}

async function launch(id) {
  const driver = new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false });
  const instance = await driver.launch({ profile: profile(id), options: { profileId: id, headless: false } });
  instances.push(instance);
  const context = instance.getContext?.();
  if (!context || !instance.updateNativeProxyStatus) throw new Error('原生状态能力未安装');
  return { instance, context, update: instance.updateNativeProxyStatus };
}

async function capture(instance, name, expected, forbidden = []) {
  if (!instance.inspectNativeProxyStatus) throw new Error('原生 InfoBar 诊断能力未安装');
  const snapshot = await instance.inspectNativeProxyStatus();
  const path = join(outputDir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  check(`capture-${name}`, (expected.length > 0 ? snapshot.visibleCount > 0 : snapshot.visibleCount === 0)
    && expected.every((value) => snapshot.message.includes(value))
    && forbidden.every((value) => !snapshot.message.includes(value)), {
    path, visibleCount: snapshot.visibleCount, message: snapshot.message,
  });
  return path;
}

async function expectProtocolError(session, params, id) {
  let rejected = false;
  try {
    await session.send('Browser.setShadowEdgeProxyStatus', params);
  } catch {
    rejected = true;
  }
  check(id, rejected);
}

let first;
let second;
try {
  first = await launch('t53-native-a');
  const session = await first.context.browser().newBrowserCDPSession();
  try {
    const base = { active: 'backup', backupExitStatus: 'checking' };
    await expectProtocolError(session, { ...base, authorization: 'invalid-token' }, 'wrong-token-rejected');
    let getRejected = false;
    try {
      await session.send('Browser.getShadowEdgeProxyStatus', { authorization: 'invalid-token' });
    } catch { getRejected = true; }
    check('diagnostic-wrong-token-rejected', getRejected);
    // 从正确令牌对应的生产 updater 验证有效调用；错误令牌绝不写入报告。
    check('backup-checking-shown', await first.update(status(first.instance.profileId, 'backup', 'checking')));
    for (const [id, invalidStatus] of [
      ['invalid-route-rejected', status(first.instance.profileId, 'invalid')],
      ['invalid-ip-rejected', status(first.instance.profileId, 'backup', 'verified', 'not-an-ip')],
      ['invalid-backup-status-rejected', status(first.instance.profileId, 'backup', 'invalid-status')],
    ]) {
      let rejected = false;
      try { await first.update(invalidStatus); } catch { rejected = true; }
      check(id, rejected);
    }
  } finally {
    await session.detach();
  }

  const firstPage = first.context.pages()[0] ?? await first.context.newPage();
  await firstPage.goto('data:text/html,<title>T53 A</title><h1>Native InfoBar A</h1>');
  await capture(first.instance, 'a-checking', ['备用代理'], ['备用 IP', '主备代理均不可用']);
  check('no-shadow-dom-banner', await firstPage.locator('[data-shadowedge-proxy-status]').count() === 0);

  check('backup-retry-shown', await first.update(status(first.instance.profileId, 'backup', 'retry-scheduled')));
  const newTabPage = await first.context.newPage();
  await newTabPage.goto('data:text/html,<title>T53 A New Tab</title><h1>New tab inherits native UI</h1>');
  await newTabPage.evaluate(() => {
    document.querySelector('[data-shadowedge-proxy-status]')?.remove();
    document.body.insertAdjacentHTML('beforeend', '<div id="page-attempt">page cannot alter browser UI</div>');
  });
  await capture(first.instance, 'a-new-tab-retry', ['备用代理'], ['备用 IP', '后台重试中']);
  check('new-tab-has-no-content-banner', await newTabPage.locator('[data-shadowedge-proxy-status]').count() === 0);

  check('backup-verified-shown', await first.update(status(
    first.instance.profileId, 'partial-backup', 'verified', '198.51.100.10',
  )));
  await capture(first.instance, 'a-verified-ipv4', ['部分备用'], ['备用 IP', '198.51.100.10']);
  check('ipv6-accepted', await first.update(status(
    first.instance.profileId, 'partial-backup', 'verified', '2001:db8::10',
  )));

  second = await launch('t53-native-b');
  check('second-instance-independent', await second.update(status(
    second.instance.profileId, 'backup', 'verified', '198.51.100.20',
  )));
  const secondPage = second.context.pages()[0] ?? await second.context.newPage();
  await secondPage.goto('data:text/html,<title>T53 B</title><h1>Native InfoBar B</h1>');
  await capture(second.instance, 'b-verified-independent', ['备用代理'], ['备用 IP', '198.51.100.20']);
  await capture(first.instance, 'a-after-b-update', ['部分备用'], ['备用 IP', '2001:db8::10', '198.51.100.20']);
  check('instance-a-dom-unaffected', await firstPage.locator('#page-attempt').count() === 0
    && await secondPage.locator('[data-shadowedge-proxy-status]').count() === 0);

  check('primary-hide-applied', await first.update(status(first.instance.profileId, 'primary')));
  await firstPage.bringToFront();
  await capture(first.instance, 'a-primary-hidden', [], ['主代理不可用', '部分资源使用备用代理', '2001:db8::10']);
  check('failed-shown', await second.update(status(second.instance.profileId, 'unavailable')));
  await capture(second.instance, 'b-failed', ['主备代理均不可用'], ['备用 IP']);

  const firstPid = first.instance.pid;
  await first.instance.close();
  instances.splice(instances.indexOf(first.instance), 1);
  let firstExited = false;
  try { process.kill(firstPid, 0); } catch { firstExited = true; }
  check('closed-instance-process-recycled', firstExited, { pid: firstPid });
  check('other-instance-survives-close', await second.update(status(
    second.instance.profileId, 'backup', 'verified', '198.51.100.20',
  )));

  const report = {
    startedAt, finishedAt: new Date().toISOString(), adapterVersion: '2026-11-17.2',
    executablePath, checks, nativeStates: checks.filter((item) => item.id.startsWith('capture-')).map((item) => item.details),
  };
  const temporary = `${outputPath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, outputPath);
  console.log(JSON.stringify({ passed: checks.filter((item) => item.passed).length, failed: checks.filter((item) => !item.passed), outputDir }, null, 2));
  if (checks.some((item) => !item.passed)) process.exitCode = 1;
} catch (error) {
  console.error(errorText(error));
  process.exitCode = 1;
} finally {
  for (const instance of instances.reverse()) await instance.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
