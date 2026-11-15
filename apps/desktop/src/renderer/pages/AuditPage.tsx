import { useEffect, useState } from 'react';
import { LOCAL_AUDIT_TARGET_TYPES } from '@shadowedge/core/audit';
import type { LocalAuditEvent, LocalAuditTargetType } from '@shadowedge/core/audit';
import { toastError, useStore } from '../store.js';

const PAGE_SIZE = 50;
const TARGET_LABELS: Record<LocalAuditTargetType, string> = {
  profile: '环境',
  'profile-group': '环境分组',
  proxy: '代理',
  account: '账号',
  session: '会话',
  rpa: '自动化',
  sync: '同步',
  kernel: '内核',
};
const ACTION_LABELS: Record<string, string> = {
  'profile:create': '创建环境',
  'profile:update': '编辑环境',
  'profile:delete': '删除环境',
  'profile:launch': '启动环境',
  'profile:launch-failed': '环境启动失败',
  'profile:startup-url-failed': '启动页面加载失败',
  'profile:exit': '环境进程退出',
  'profile:close': '关闭环境',
  'profile:export': '导出环境',
  'profile:import': '导入环境',
  'profile:switch-site': '切换平台站点',
  'profile:restorePrimaryProxy': '切回主代理',
  'profile:kernel-upgrade-prepare': '准备内核升级',
  'profile:kernel-upgrade-commit': '确认内核升级',
  'profile-group:save': '保存环境分组',
  'profile-group:delete': '删除环境分组',
  'proxy:upsert': '保存代理',
  'proxy:delete': '删除代理',
  'proxy:importBulk': '批量导入代理',
  'account:upsert': '保存账号凭据',
  'account:delete': '删除账号凭据',
  'account:autofill': '自动填充账号',
  'rpa:save': '保存工作流',
  'rpa:delete': '删除工作流',
  'rpa:run': '运行工作流',
  'rpa:recording:start': '开始录制',
  'rpa:recording:stop': '停止录制',
  'rpa:schedule:save': '保存定时任务',
  'rpa:schedule:run': '执行定时任务',
  'kernel:configure': '配置内核',
  'kernel:install': '安装内核',
  'kernel:activate': '激活内核',
};

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

export function AuditPage() {
  const { profiles, proxies, groups } = useStore();
  const [events, setEvents] = useState<LocalAuditEvent[]>([]);
  const [targetType, setTargetType] = useState<LocalAuditTargetType | ''>('');
  const [cursors, setCursors] = useState<number[]>([]);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const beforeSeq = cursors[cursors.length - 1];

  useEffect(() => {
    let active = true;
    setLoading(true);
    window.shadowedge.api['audit:list']({
      targetType: targetType || undefined,
      beforeSeq,
      limit: PAGE_SIZE,
    })
      .then((items) => {
        if (active) setEvents(items);
      })
      .catch(toastError)
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [targetType, beforeSeq, reload]);

  const targetName = (event: LocalAuditEvent): string => {
    if (!event.targetId) return '—';
    if (event.targetType === 'profile') {
      return profiles.find((item) => item.id === event.targetId)?.name ?? event.targetId;
    }
    if (event.targetType === 'proxy') {
      return proxies.find((item) => item.id === event.targetId)?.label ?? event.targetId;
    }
    if (event.targetType === 'profile-group') {
      return groups.find((item) => item.id === event.targetId)?.name ?? event.targetId;
    }
    return event.targetId;
  };

  return (
    <section style={{ maxWidth: 1180 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <h2 style={{ margin: 0, flex: 1 }}>操作日志</h2>
        <select
          aria-label="日志资源类型"
          value={targetType}
          onChange={(event) => {
            setTargetType(event.target.value as LocalAuditTargetType | '');
            setCursors([]);
          }}
          style={{ padding: 8 }}
        >
          <option value="">全部资源</option>
          {LOCAL_AUDIT_TARGET_TYPES.map((type) => (
            <option key={type} value={type}>
              {TARGET_LABELS[type]}
            </option>
          ))}
        </select>
        <button type="button" onClick={() => setReload((value) => value + 1)} disabled={loading}>
          {loading ? '读取中…' : '刷新'}
        </button>
      </div>
      <p style={{ color: '#666', fontSize: 13 }}>
        仅展示本机操作记录；详情已脱敏，不包含密码、Cookie、令牌或 URL
        查询参数。日志只读，不能在此修改或删除。
      </p>
      <div style={{ border: '1px solid #e5e7eb', borderRadius: 8, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead style={{ background: '#f9fafb' }}>
            <tr>
              <th style={{ textAlign: 'left', padding: 10 }}>时间</th>
              <th style={{ textAlign: 'left', padding: 10 }}>操作</th>
              <th style={{ textAlign: 'left', padding: 10 }}>资源</th>
              <th style={{ textAlign: 'left', padding: 10 }}>对象</th>
              <th style={{ textAlign: 'left', padding: 10 }}>详情</th>
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.seq} style={{ borderTop: '1px solid #eef0f2', verticalAlign: 'top' }}>
                <td style={{ padding: 10, whiteSpace: 'nowrap' }}>{formatTime(event.at)}</td>
                <td style={{ padding: 10 }}>
                  <div>{ACTION_LABELS[event.action] ?? event.action}</div>
                  <small style={{ color: '#888' }}>{event.action}</small>
                </td>
                <td style={{ padding: 10 }}>{TARGET_LABELS[event.targetType]}</td>
                <td style={{ padding: 10, maxWidth: 210, overflowWrap: 'anywhere' }}>
                  {targetName(event)}
                </td>
                <td style={{ padding: 10, maxWidth: 360, overflowWrap: 'anywhere', color: '#555' }}>
                  {event.detail ? JSON.stringify(event.detail) : '—'}
                </td>
              </tr>
            ))}
            {!loading && events.length === 0 && (
              <tr>
                <td colSpan={5} style={{ padding: 32, textAlign: 'center', color: '#888' }}>
                  暂无匹配的操作记录
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        <button
          type="button"
          disabled={cursors.length === 0 || loading}
          onClick={() => setCursors((items) => items.slice(0, -1))}
        >
          上一页
        </button>
        <span style={{ alignSelf: 'center', color: '#666', fontSize: 13 }}>
          第 {cursors.length + 1} 页
        </span>
        <button
          type="button"
          disabled={events.length < PAGE_SIZE || loading}
          onClick={() => {
            const last = events[events.length - 1];
            if (last) setCursors((items) => [...items, last.seq]);
          }}
        >
          下一页
        </button>
      </div>
    </section>
  );
}
