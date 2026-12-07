import type {
  IsoDateTime,
  LaunchResult,
  LocalAuditEvent,
  LocalAuditQuery,
  LocalAuditTargetType,
  Uuid,
} from '@shadowedge/core';
import { LOCAL_AUDIT_TARGET_TYPES, ShadowEdgeError } from '@shadowedge/core';
import { allRows, type ShadowEdgeDb } from './db.js';

const SENSITIVE_DETAIL_KEY =
  /password|passwd|secret|token|cookie|authorization|private.?key|credential/i;
const MAX_DETAIL_DEPTH = 4;

function sanitizeWebUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[non-web-url]';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return (/^https?:\/\//i.test(value) ? sanitizeWebUrl(value) : value).slice(0, 2000);
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (depth >= MAX_DETAIL_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
      output[key] = SENSITIVE_DETAIL_KEY.test(key) ? '[redacted]' : sanitizeValue(item, depth + 1);
    }
    return output;
  }
  return String(value).slice(0, 2000);
}

function sanitizeRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return sanitizeValue(value) as Record<string, unknown>;
}

interface AuditRow {
  seq: number;
  at: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string | null;
  detail: string | null;
}

function parseTargetType(value: string): LocalAuditTargetType | undefined {
  return LOCAL_AUDIT_TARGET_TYPES.find((targetType) => targetType === value);
}

function parseDetail(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return sanitizeRecord(parsed);
  } catch {
    return undefined;
  }
}

function normalizeTimestamp(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new ShadowEdgeError('E_INVALID_INPUT', `审计${label}无效`);
  }
  return new Date(timestamp).toISOString();
}

/** 本地审计日志：只追加记录；读写边界均脱敏，避免历史记录绕过展示层过滤。 */
export class AuditLog {
  constructor(private readonly handle: ShadowEdgeDb) {}

  record(
    action: string,
    targetType: LocalAuditTargetType,
    targetId?: string,
    detail?: unknown,
  ): void {
    const safeDetail = sanitizeRecord(detail);
    this.handle.db
      .prepare(
        'INSERT INTO audit_local (at, actor, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        new Date().toISOString(),
        'local-user',
        action,
        targetType,
        targetId ?? null,
        safeDetail === undefined ? null : JSON.stringify(safeDetail),
      );
  }

  list(query: LocalAuditQuery = {}): LocalAuditEvent[] {
    const requestedLimit = query.limit ?? 100;
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(Math.trunc(requestedLimit), 200))
      : 100;
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.beforeSeq !== undefined && Number.isFinite(query.beforeSeq) && query.beforeSeq > 0) {
      clauses.push('seq < ?');
      params.push(Math.trunc(query.beforeSeq));
    }
    if (query.targetType) {
      clauses.push('target_type = ?');
      params.push(query.targetType);
    }
    if (query.targetId) {
      clauses.push('target_id = ?');
      params.push(query.targetId);
    }
    if (query.action !== undefined) {
      const action = query.action.trim();
      if (!action || action.length > 128) {
        throw new ShadowEdgeError('E_INVALID_INPUT', '审计操作筛选无效');
      }
      clauses.push('action = ?');
      params.push(action);
    }
    const fromAt = normalizeTimestamp(query.fromAt, '开始时间');
    const toAt = normalizeTimestamp(query.toAt, '结束时间');
    if (fromAt && toAt && Date.parse(fromAt) >= Date.parse(toAt)) {
      throw new ShadowEdgeError('E_INVALID_INPUT', '审计时间范围无效');
    }
    if (fromAt) {
      clauses.push('at >= ?');
      params.push(fromAt);
    }
    if (toAt) {
      clauses.push('at < ?');
      params.push(toAt);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = allRows<AuditRow>(
      this.handle.db,
      `SELECT seq, at, actor, action, target_type, target_id, detail FROM audit_local ${where} ORDER BY seq DESC LIMIT ?`,
      ...params,
      limit,
    );
    const events: LocalAuditEvent[] = [];
    for (const row of rows) {
      const targetType = parseTargetType(row.target_type);
      if (!targetType) continue;
      const detail = parseDetail(row.detail);
      events.push({
        seq: row.seq,
        at: row.at,
        actor: row.actor,
        action: row.action,
        targetType,
        targetId: row.target_id ?? undefined,
        detail,
      });
    }
    return events;
  }
}

/** 会话记录：每次环境启动/关闭留痕，用于崩溃恢复与操作时间线。 */
export class SessionRepository {
  constructor(private readonly handle: ShadowEdgeDb) {}

  start(result: LaunchResult): void {
    this.handle.db
      .prepare(
        'INSERT INTO sessions (id, profile_id, pid, ws_endpoint, started_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        result.sessionId,
        result.profileId,
        result.pid ?? null,
        result.wsEndpoint ?? null,
        result.startedAt,
      );
  }

  end(profileId: Uuid, endedAt: IsoDateTime = new Date().toISOString()): void {
    this.handle.db
      .prepare('UPDATE sessions SET ended_at = ? WHERE profile_id = ? AND ended_at IS NULL')
      .run(endedAt, profileId);
  }

  /** 应用重启后调用：上次异常退出留下的未关闭会话统一标记结束。 */
  sweepOrphans(endedAt: IsoDateTime = new Date().toISOString()): number {
    const r = this.handle.db
      .prepare('UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL')
      .run(endedAt);
    return Number(r.changes);
  }
}
