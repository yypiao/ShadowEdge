import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrandConfig } from '@shadowedge/core';

const DATAPACK_V5 = 5;
const ENCODING_UTF8 = 1;

/**
 * 替换面向用户的产品名，但保留技术域名（chromium.org）与上游开源版权声明。
 */
export function replaceBrandInUiString(text: string, brandName: string): string {
  if (!text.includes('Chromium')) return text;
  if (/The Chromium Authors|chromium\.org/i.test(text)) return text;
  return text.replace(/\bChromium\b/g, brandName);
}

/**
 * 无损重写 Chromium DataPack v5（UTF-8）二进制资源包中的界面品牌文案。
 * 完整保留资源 ID、顺序与 alias 表，不修改任何非品牌条目。
 */
export function rewriteDataPackV5Brand(buffer: Buffer, brandName: string): Buffer | undefined {
  if (buffer.byteLength < 12) return undefined;
  const version = buffer.readUInt32LE(0);
  const encoding = buffer.readUInt8(4);
  if (version !== DATAPACK_V5 || encoding !== ENCODING_UTF8) return undefined;

  const resourceCount = buffer.readUInt16LE(8);
  const aliasCount = buffer.readUInt16LE(10);
  const resourceTableBytes = (resourceCount + 1) * 6;
  const aliasTableOffset = 12 + resourceTableBytes;
  const aliasTableBytes = aliasCount * 4;
  if (aliasTableOffset + aliasTableBytes > buffer.byteLength) return undefined;

  const ids: number[] = [];
  const offsets: number[] = [];
  for (let i = 0; i <= resourceCount; i++) {
    const pos = 12 + i * 6;
    ids.push(buffer.readUInt16LE(pos));
    offsets.push(buffer.readUInt32LE(pos + 2));
  }

  const payloads: Buffer[] = [];
  let changed = false;
  let totalPayloadBytes = 0;

  for (let i = 0; i < resourceCount; i++) {
    const start = offsets[i]!;
    const end = offsets[i + 1]!;
    if (start > end || end > buffer.byteLength) return undefined;
    const slice = buffer.subarray(start, end);
    if (slice.includes(Buffer.from('Chromium', 'utf8'))) {
      const original = slice.toString('utf8');
      const replaced = replaceBrandInUiString(original, brandName);
      if (replaced !== original) {
        const next = Buffer.from(replaced, 'utf8');
        payloads.push(next);
        totalPayloadBytes += next.byteLength;
        changed = true;
        continue;
      }
    }
    payloads.push(slice);
    totalPayloadBytes += slice.byteLength;
  }

  if (!changed) return undefined;

  const headerAndTablesLen = aliasTableOffset + aliasTableBytes;
  const out = Buffer.allocUnsafe(headerAndTablesLen + totalPayloadBytes);
  // 拷贝头部与 alias 表
  buffer.copy(out, 0, 0, 12);
  buffer.copy(out, aliasTableOffset, aliasTableOffset, aliasTableOffset + aliasTableBytes);

  let cursor = headerAndTablesLen;
  for (let i = 0; i < resourceCount; i++) {
    const pos = 12 + i * 6;
    out.writeUInt16LE(ids[i]!, pos);
    out.writeUInt32LE(cursor, pos + 2);
    const chunk = payloads[i]!;
    chunk.copy(out, cursor);
    cursor += chunk.byteLength;
  }
  // 哨兵条目（sentinel）
  const sentinelPos = 12 + resourceCount * 6;
  out.writeUInt16LE(ids[resourceCount]!, sentinelPos);
  out.writeUInt32LE(cursor, sentinelPos + 2);

  return out;
}

/**
 * 仅对 APFS 克隆出的品牌主控 .app 内的 locale.pak 执行菜单/产品名品牌化，
 * 绝不触碰原始内核包，使 macOS 顶部菜单栏与下拉项（关于/隐藏/退出）完全呈现品牌名称。
 */
export function rebrandAppLocalePaks(appPath: string, brand: BrandConfig): number {
  const versionsDir = join(
    appPath,
    'Contents',
    'Frameworks',
    'Chromium Framework.framework',
    'Versions',
  );
  if (!existsSync(versionsDir)) return 0;

  let updated = 0;
  for (const versionEntry of readdirSync(versionsDir)) {
    const resourcesDir = join(versionsDir, versionEntry, 'Resources');
    if (!existsSync(resourcesDir)) continue;
    for (const locale of ['en.lproj', 'en_GB.lproj', 'zh_CN.lproj', 'zh_TW.lproj']) {
      const pakPath = join(resourcesDir, locale, 'locale.pak');
      if (!existsSync(pakPath)) continue;
      const brandLabel = locale.startsWith('zh') ? brand.displayName : brand.nameEn;
      const rewritten = rewriteDataPackV5Brand(readFileSync(pakPath), brandLabel);
      if (rewritten) {
        // 先删再写，断开 APFS CoW 写时复制引用，确保绝不修改源内核文件。
        rmSync(pakPath, { force: true });
        writeFileSync(pakPath, rewritten);
        updated += 1;
      }
    }
  }
  return updated;
}
