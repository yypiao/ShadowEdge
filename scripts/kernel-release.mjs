#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { AwsClient } from 'aws4fetch';

const usage = `用法：
  node scripts/kernel-release.mjs publish --archive <kernel.zip> --download-url <https://...> --channel <dev|beta|stable> [--channel ...] [选项]
  node scripts/kernel-release.mjs publish --archive <kernel.zip> --s3-upload s3://shadowedge-kernel/releases/<version>/kernel.zip --channel dev [选项]
  node scripts/kernel-release.mjs status <releaseVersion> --status <published|paused|revoked|superseded> [--reason <原因>]

必需环境变量：
  KERNEL_PUBLISH_TOKEN                 与 Go 服务端一致的发布令牌（至少 32 位）
  KERNEL_RELEASE_SERVER_URL            Go 服务地址，也可用 --server 指定
  KERNEL_S3_ENDPOINT                   --s3-upload 使用的 S3/RustFS 地址
  KERNEL_S3_REGION                     S3 区域，默认 us-east-1
  KERNEL_S3_ACCESS_KEY                 S3 写入 Access Key
  KERNEL_S3_SECRET_KEY                 S3 写入 Secret Key

publish 选项：
  --server <url>                       默认读取 KERNEL_RELEASE_SERVER_URL
  --release-version <version>           默认读取 ZIP 内 kernel-manifest.json
  --chromium-version <version>          默认从 releaseVersion 的数字前缀推断
  --patch-revision <number>             默认从 -rN 后缀推断，否则为 1
  --severity <optional|recommended|critical>  默认 optional
  --status <draft|published>           默认 published
  --notes <text>
  --min-app-version <semver>
  --max-app-version <semver>
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'publish') await publish(parseArgs(rest));
  else if (command === 'status') await setStatus(rest);
  else {
    process.stderr.write(usage);
    process.exitCode = 2;
  }
}

async function publish(args) {
  if (!args.archive || (!args['download-url'] && !args['s3-upload']) ||
    (args['download-url'] && args['s3-upload']) || args.channel.length === 0) {
    fail('publish 必须且只能提供 --download-url 或 --s3-upload 之一，并至少指定一个 --channel');
  }
  const archive = resolve(args.archive);
  if (!existsSync(archive)) fail(`内核包不存在: ${archive}`);
  const manifest = readPackageManifest(archive);
  const releaseVersion = args['release-version'] ?? manifest.kernelVersion;
  if (typeof releaseVersion !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(releaseVersion)) {
    fail('releaseVersion 格式无效');
  }
  if (args['release-version'] && args['release-version'] !== manifest.kernelVersion) {
    fail('--release-version 与 ZIP 内清单不一致，拒绝发布');
  }
  const inferredChromium = releaseVersion.match(/^\d+\.\d+\.\d+\.\d+/)?.[0];
  const chromiumVersion = args['chromium-version'] ?? inferredChromium;
  if (!chromiumVersion) fail('无法从版本号推断 chromiumVersion，请显式传入 --chromium-version');
  const inferredPatch = releaseVersion.match(/-r(\d+)$/)?.[1];
  const patchRevision = Number(args['patch-revision'] ?? inferredPatch ?? 1);
  if (!Number.isInteger(patchRevision) || patchRevision < 1) fail('patch-revision 必须是正整数');
  const severity = args.severity ?? 'optional';
  if (!['optional', 'recommended', 'critical'].includes(severity)) fail('severity 无效');
  const status = args.status ?? 'published';
  if (!['draft', 'published'].includes(status)) fail('新发布 status 只能是 draft 或 published');
  for (const channel of args.channel) {
    if (!['dev', 'beta', 'stable'].includes(channel)) fail(`渠道无效: ${channel}`);
  }
  let downloadUrl = args['download-url'];
  if (downloadUrl) assertHttpUrl(downloadUrl);
  const s3Target = args['s3-upload'] ? parseS3Url(args['s3-upload']) : undefined;
  const info = await stat(archive);
  if (!info.isFile() || info.size <= 0 || info.size > 8 * 1024 ** 3) fail('内核包大小无效');
  const sha256 = await sha256File(archive);
  let s3Upload;
  if (s3Target) {
    s3Upload = await uploadToS3(s3Target, archive, sha256);
    downloadUrl = s3Target.raw;
  }
  const payload = {
    releaseVersion,
    chromiumVersion,
    patchRevision,
    releaseNotes: args.notes ?? '',
    severity,
    minAppVersion: args['min-app-version'] ?? '',
    maxAppVersion: args['max-app-version'] ?? '',
    status,
    artifact: {
      platform: manifest.platform,
      arch: manifest.arch,
      fileName: basename(archive),
      sizeBytes: info.size,
      sha256,
      downloadUrl,
    },
    channels: [...new Set(args.channel)],
  };
  const result = await apiRequest('/v1/admin/kernel/releases', args.server, {
    method: 'POST', body: payload,
  });
  process.stdout.write(`${JSON.stringify({
    ok: true, action: 'publish', releaseVersion, channels: payload.channels,
    platform: manifest.platform, arch: manifest.arch, sizeBytes: info.size, sha256,
    ...(s3Upload ? { s3: s3Upload } : {}), result,
  }, null, 2)}\n`);
}

async function setStatus(argv) {
  const [version, ...rest] = argv;
  if (!version || version.startsWith('--')) fail('status 缺少 releaseVersion');
  const args = parseArgs(rest);
  const status = args.status;
  if (!['published', 'paused', 'revoked', 'superseded'].includes(status)) fail('status 无效');
  if (status === 'revoked' && !args.reason) fail('撤销版本必须提供 --reason');
  const result = await apiRequest(`/v1/admin/kernel/releases/${encodeURIComponent(version)}/status`, args.server, {
    method: 'POST',
    body: { status, revokeReason: args.reason ?? '' },
  });
  process.stdout.write(`${JSON.stringify({ ok: true, action: 'status', version, status, result }, null, 2)}\n`);
}

function parseArgs(argv) {
  const result = { channel: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) fail(`未知参数: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) fail(`--${key} 缺少值`);
    if (key === 'channel') result.channel.push(value);
    else result[key] = value;
    index += 1;
  }
  return result;
}

function readPackageManifest(archive) {
  const result = spawnSync('unzip', ['-p', archive, 'kernel-manifest.json'], { encoding: 'utf8' });
  if (result.status !== 0) fail('无法读取 ZIP 内 kernel-manifest.json；请确认 unzip 可用且包结构正确');
  let manifest;
  try { manifest = JSON.parse(result.stdout); }
  catch { fail('kernel-manifest.json 不是有效 JSON'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
    typeof manifest.kernelVersion !== 'string' ||
    !['macos', 'windows', 'linux'].includes(manifest.platform) ||
    typeof manifest.arch !== 'string') {
    fail('内核清单缺少 kernelVersion/platform/arch');
  }
  return manifest;
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function apiRequest(path, serverArg, options) {
  const token = process.env.KERNEL_PUBLISH_TOKEN;
  const server = serverArg ?? process.env.KERNEL_RELEASE_SERVER_URL;
  if (!token || token.length < 32) fail('KERNEL_PUBLISH_TOKEN 未设置或少于 32 位');
  if (!server) fail('缺少 --server 或 KERNEL_RELEASE_SERVER_URL');
  let base;
  try { base = new URL(server); }
  catch { fail('发布服务地址无效'); }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') fail('发布服务只支持 HTTP(S)');
  const url = new URL(path, base);
  let response;
  try {
    response = await fetch(url, {
      method: options.method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(options.body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    fail(`无法连接发布服务: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; }
  catch { payload = { message: text }; }
  if (!response.ok) {
    const code = payload && typeof payload.code === 'string' ? payload.code : `HTTP_${response.status}`;
    const message = payload && typeof payload.message === 'string' ? payload.message : '发布请求失败';
    fail(`${code}: ${message}`);
  }
  return payload;
}

function assertHttpUrl(value) {
  let url;
  try { url = new URL(value); }
  catch { fail('--download-url 不是有效 URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    fail('--download-url 必须是不带凭据的 HTTP(S) URL');
  }
}

function parseS3Url(value) {
  let url;
  try { url = new URL(value); }
  catch { fail('--s3-upload 不是有效 S3 URL'); }
  const key = url.pathname.replace(/^\/+/, '');
  if (url.protocol !== 's3:' || !url.host || url.username || url.password || url.search || url.hash ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(url.host) ||
    !/^[A-Za-z0-9._/-]{1,1024}$/.test(key) || key.split('/').some((part) => !part || part === '.' || part === '..')) {
    fail('--s3-upload 必须是 s3://桶/对象键，且对象键只使用字母、数字、点、下划线、连字符和 /');
  }
  return { raw: `s3://${url.host}/${key}`, bucket: url.host, key };
}

async function uploadToS3(target, archive, sha256) {
  const endpoint = process.env.KERNEL_S3_ENDPOINT;
  const accessKeyId = process.env.KERNEL_S3_ACCESS_KEY;
  const secretAccessKey = process.env.KERNEL_S3_SECRET_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    fail('--s3-upload 需要 KERNEL_S3_ENDPOINT、KERNEL_S3_ACCESS_KEY、KERNEL_S3_SECRET_KEY');
  }
  let parsed;
  try { parsed = new URL(endpoint); }
  catch { fail('KERNEL_S3_ENDPOINT 无效'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password ||
    parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    fail('KERNEL_S3_ENDPOINT 必须是不带路径、凭据和查询参数的 HTTP(S) 地址');
  }
  const base = parsed.toString().replace(/\/$/, '');
  const url = `${base}/${target.bucket}/${target.key}`;
  const client = new AwsClient({
    accessKeyId, secretAccessKey, region: process.env.KERNEL_S3_REGION || 'us-east-1',
    service: 's3', retries: 2,
  });
  const head = await client.fetch(url, { method: 'HEAD' });
  if (head.status === 200) {
    if (head.headers.get('x-amz-meta-sha256') !== sha256) {
      fail('S3 对象已存在且不是同一个 ZIP；为避免覆盖不可变发布物，请使用新的版本号或对象键');
    }
    return { bucket: target.bucket, key: target.key, state: 'already-exists' };
  }
  if (head.status !== 404) {
    fail(`检查 S3 对象失败（HTTP ${head.status}）；请确认凭证、桶和 endpoint`);
  }

  const body = await readFile(archive);
  const response = await client.fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/zip', 'x-amz-meta-sha256': sha256 },
    body,
  });
  if (!response.ok) {
    fail(`上传 S3 失败（HTTP ${response.status}）`);
  }
  return { bucket: target.bucket, key: target.key, state: 'uploaded' };
}

function fail(message) {
  process.stderr.write(`发布失败：${message}\n`);
  process.exit(1);
}

await main();
