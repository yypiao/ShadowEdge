import { describe, expect, it } from 'vitest';
import { replaceBrandInUiString, rewriteDataPackV5Brand } from '../src/pak-rebrand.js';

function buildMinimalDataPackV5(entries: Array<{ id: number; text: string }>): Buffer {
  const resourceCount = entries.length;
  const headerAndTable = 12 + (resourceCount + 1) * 6;
  const chunks = entries.map((e) => Buffer.from(e.text, 'utf8'));
  const totalBytes = headerAndTable + chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const buf = Buffer.alloc(totalBytes);
  buf.writeUInt32LE(5, 0);
  buf.writeUInt8(1, 4);
  buf.writeUInt16LE(resourceCount, 8);
  buf.writeUInt16LE(0, 10);

  let cursor = headerAndTable;
  for (let i = 0; i < resourceCount; i++) {
    buf.writeUInt16LE(entries[i]!.id, 12 + i * 6);
    buf.writeUInt32LE(cursor, 12 + i * 6 + 2);
    chunks[i]!.copy(buf, cursor);
    cursor += chunks[i]!.byteLength;
  }
  buf.writeUInt16LE(0, 12 + resourceCount * 6);
  buf.writeUInt32LE(cursor, 12 + resourceCount * 6 + 2);
  return buf;
}

function readDataPackV5(buf: Buffer): Record<number, string> {
  const count = buf.readUInt16LE(8);
  const out: Record<number, string> = {};
  for (let i = 0; i < count; i++) {
    const id = buf.readUInt16LE(12 + i * 6);
    const start = buf.readUInt32LE(12 + i * 6 + 2);
    const end = buf.readUInt32LE(12 + (i + 1) * 6 + 2);
    out[id] = buf.subarray(start, end).toString('utf8');
  }
  return out;
}

describe('pak-rebrand', () => {
  it('rewrites product and macOS app menu strings while preserving upstream attribution and URLs', () => {
    const raw = buildMinimalDataPackV5([
      { id: 102, text: 'Chromium' },
      { id: 801, text: 'About Chromium' },
      { id: 875, text: '退出 Chromium' },
      { id: 961, text: 'The Chromium Authors' },
      { id: 990, text: 'https://www.chromium.org' },
    ]);

    const rewritten = rewriteDataPackV5Brand(raw, '钧界 JueJie');
    expect(rewritten).toBeDefined();
    const parsed = readDataPackV5(rewritten!);
    expect(parsed[102]).toBe('钧界 JueJie');
    expect(parsed[801]).toBe('About 钧界 JueJie');
    expect(parsed[875]).toBe('退出 钧界 JueJie');
    expect(parsed[961]).toBe('The Chromium Authors');
    expect(parsed[990]).toBe('https://www.chromium.org');
  });

  it('supports variable brand names for future rebranding', () => {
    expect(replaceBrandInUiString('Quit Chromium', 'StarDeck')).toBe('Quit StarDeck');
    expect(replaceBrandInUiString('关于 Chromium', '星界浏览器')).toBe('关于 星界浏览器');
  });
});
