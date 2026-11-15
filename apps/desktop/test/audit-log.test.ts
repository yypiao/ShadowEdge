import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type ShadowEdgeDb } from '../src/main/services/db.js';
import { AuditLog } from '../src/main/services/local-records.js';

describe('本地操作日志', () => {
  let handle: ShadowEdgeDb;
  let audit: AuditLog;

  beforeEach(() => {
    handle = openDatabase(':memory:');
    audit = new AuditLog(handle);
  });

  afterEach(() => handle.close());

  it('按时间倒序筛选并使用稳定游标分页', () => {
    audit.record('profile:create', 'profile', 'p1', { name: 'one' });
    audit.record('proxy:upsert', 'proxy', 'proxy1', { label: 'proxy' });
    audit.record('profile:launch', 'profile', 'p1', { sessionId: 'session1' });
    audit.record('profile:close', 'profile', 'p2');

    const latest = audit.list({ limit: 2 });
    expect(latest.map((event) => event.action)).toEqual(['profile:close', 'profile:launch']);
    const older = audit.list({ limit: 2, beforeSeq: latest[1]!.seq });
    expect(older.map((event) => event.action)).toEqual(['proxy:upsert', 'profile:create']);
    expect(
      audit.list({ targetType: 'profile', targetId: 'p1' }).map((event) => event.action),
    ).toEqual(['profile:launch', 'profile:create']);
    expect(audit.list({ limit: 0 })).toHaveLength(1);
    expect(audit.list({ limit: 1000 })).toHaveLength(4);
  });

  it('写入和读取边界都递归移除凭据与 URL query/hash', () => {
    audit.record('account:upsert', 'account', 'a1', {
      password: 'plain-password',
      nested: { token: 'secret-token', cookie: 'session-cookie', safe: 1 },
      origin: 'https://user:pass@example.com/login?secret=query#fragment',
      fields: ['username', 'password'],
    });
    handle.db
      .prepare(
        "INSERT INTO audit_local (at, actor, action, target_type, target_id, detail) VALUES (?, 'local-user', 'legacy', 'profile', 'legacy', ?)",
      )
      .run(
        new Date().toISOString(),
        JSON.stringify({
          authorization: 'Bearer legacy',
          url: 'https://example.com/path?token=legacy#hash',
        }),
      );

    const [legacy, current] = audit.list({ limit: 2 });
    expect(current!.detail).toEqual({
      password: '[redacted]',
      nested: { token: '[redacted]', cookie: '[redacted]', safe: 1 },
      origin: 'https://example.com/login',
      fields: ['username', 'password'],
    });
    expect(legacy!.detail).toEqual({
      authorization: '[redacted]',
      url: 'https://example.com/path',
    });
    const stored = handle.db
      .prepare('SELECT detail FROM audit_local WHERE action = ?')
      .get('account:upsert');
    expect(JSON.stringify(stored)).not.toContain('plain-password');
    expect(JSON.stringify(stored)).not.toContain('secret-token');
    expect(JSON.stringify(stored)).not.toContain('session-cookie');
    expect(JSON.stringify(stored)).not.toContain('user:pass');
  });

  it('损坏或旧版详情不会阻断时间线', () => {
    handle.db
      .prepare(
        "INSERT INTO audit_local (at, actor, action, target_type, target_id, detail) VALUES (?, 'local-user', 'broken', 'profile', 'p1', '{bad-json')",
      )
      .run(new Date().toISOString());
    expect(audit.list()).toEqual([
      expect.objectContaining({ action: 'broken', targetType: 'profile', detail: undefined }),
    ]);
  });
});
