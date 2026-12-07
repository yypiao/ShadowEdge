export type AuditDateRange =
  | { ok: true; fromAt?: string; toAt?: string }
  | { ok: false; error: string };

const DATE_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 日期输入按用户本地时区解释；结束日期转换为次日零点，从而包含当天。 */
function startOfLocalDay(value: string): Date | null | undefined {
  if (!value) return undefined;
  const match = DATE_INPUT_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date;
}

export function parseAuditDateRange(fromDate: string, toDate: string): AuditDateRange {
  const from = startOfLocalDay(fromDate);
  const to = startOfLocalDay(toDate);
  if (from === null || to === null) {
    return { ok: false, error: '日期格式无效，请重新选择。' };
  }
  if (from && to && from.getTime() > to.getTime()) {
    return { ok: false, error: '开始日期不能晚于结束日期。' };
  }
  const toExclusive = to
    ? new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)
    : undefined;
  return {
    ok: true,
    fromAt: from?.toISOString(),
    toAt: toExclusive?.toISOString(),
  };
}
