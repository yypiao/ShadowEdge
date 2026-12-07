import { describe, expect, it } from 'vitest';
import { parseAuditDateRange } from '../src/renderer/pages/audit-filters.js';

describe('审计日期筛选', () => {
  it('空日期不限制范围，单日筛选包含当天', () => {
    expect(parseAuditDateRange('', '')).toEqual({ ok: true });

    const range = parseAuditDateRange('2026-12-07', '2026-12-07');
    expect(range.ok).toBe(true);
    if (!range.ok) return;
    expect(range.fromAt).toBeDefined();
    expect(range.toAt).toBeDefined();
    const from = new Date(range.fromAt!);
    const to = new Date(range.toAt!);
    expect(from.getHours()).toBe(0);
    expect(to.getHours()).toBe(0);
    expect(to.getTime() - from.getTime()).toBeGreaterThanOrEqual(23 * 60 * 60 * 1000);
    expect(to.getTime() - from.getTime()).toBeLessThanOrEqual(25 * 60 * 60 * 1000);
  });

  it('拒绝不存在的日期和倒置范围', () => {
    expect(parseAuditDateRange('2026-02-30', '')).toEqual({
      ok: false,
      error: '日期格式无效，请重新选择。',
    });
    expect(parseAuditDateRange('2026-12-08', '2026-12-07')).toEqual({
      ok: false,
      error: '开始日期不能晚于结束日期。',
    });
  });
});
