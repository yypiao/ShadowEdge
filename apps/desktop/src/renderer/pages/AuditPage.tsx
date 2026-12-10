import { useEffect, useState } from 'react';
import { LOCAL_AUDIT_TARGET_TYPES } from '@shadowedge/core/audit';
import type { LocalAuditEvent, LocalAuditTargetType } from '@shadowedge/core/audit';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { errorMessage, toastError, useStore } from '../store.js';
import { parseAuditDateRange } from './audit-filters.js';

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
  workspace: '工作区',
};
const ACTION_LABELS: Record<string, string> = {
  'profile:create': '创建环境',
  'profile:update': '编辑环境',
  'profile:trash': '环境移入回收站',
  'profile:restore': '恢复环境',
  'profile:delete': '永久删除环境',
  'profile:launch': '启动环境',
  'profile:launch-failed': '环境启动失败',
  'profile:startup-url-failed': '启动页面加载失败',
  'profile:exit': '环境自行退出',
  'profile:close': '关闭环境',
  'profile:export': '导出环境',
  'profile:exportInventory': '导出环境清单',
  'profile:import': '导入环境',
  'profile:reorder': '调整环境顺序',
  'workspace:exportBackup': '导出工作区备份',
  'workspace:restoreBackup': '恢复工作区备份',
  'profileState:checkpoint': '保存登录态版本',
  'profileState:restore': '恢复登录态版本',
  'profileState:upload': '上传云端登录态',
  'profileState:restoreCloud': '恢复云端登录态',
  'profile:switch-site': '切换平台站点',
  'fingerprint:rotate': '随机更换指纹',
  'profile:restorePrimaryProxy': '切回主代理',
  'profile:upsertProxyResourceRoute': '保存固定资源路由',
  'profile:learnProxyResourceRoute': '自动学习固定资源路由',
  'profile:deleteProxyResourceRoute': '删除固定资源路由',
  'profile:kernel-upgrade-prepare': '准备内核升级',
  'profile:kernel-upgrade-commit': '确认内核升级',
  'profile-group:save': '保存环境分组',
  'profile-group:delete': '删除环境分组',
  'proxy:upsert': '保存代理',
  'proxy:delete': '删除代理',
  'proxy:importBulk': '批量导入代理',
  'proxy:clash-verge-select': '从 Clash Verge 添加节点',
  'account:upsert': '保存账号凭据',
  'account:delete': '账号凭据移入回收站',
  'account:restore': '恢复账号凭据',
  'account:deletePermanently': '永久删除账号凭据',
  'account:autofill': '自动填充账号',
  'passkey:register': '登记 Passkey',
  'passkey:assert': '使用 Passkey 验证',
  'passkey:delete': '删除 Passkey',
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
const ACTION_OPTIONS = Object.entries(ACTION_LABELS)
  .sort(([left], [right]) => left.localeCompare(right));

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

export function AuditPage() {
  const { profiles, proxies, groups } = useStore();
  const [events, setEvents] = useState<LocalAuditEvent[]>([]);
  const [targetType, setTargetType] = useState<LocalAuditTargetType | ''>('');
  const [profileId, setProfileId] = useState('');
  const [action, setAction] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [cursors, setCursors] = useState<number[]>([]);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const beforeSeq = cursors[cursors.length - 1];
  const dateRange = parseAuditDateRange(fromDate, toDate);
  const dateError = dateRange.ok ? undefined : dateRange.error;
  const fromAt = dateRange.ok ? dateRange.fromAt : undefined;
  const toAt = dateRange.ok ? dateRange.toAt : undefined;
  const targetId = targetType === 'profile' && profileId ? profileId : undefined;
  const hasFilters = Boolean(targetType || profileId || action || fromDate || toDate);

  useEffect(() => {
    let active = true;
    if (dateError) {
      setEvents([]);
      setLoadError(undefined);
      setLoading(false);
      return () => { active = false; };
    }

    setLoading(true);
    setEvents([]);
    setLoadError(undefined);
    window.shadowedge.api['audit:list']({
      targetType: targetType || undefined,
      targetId,
      action: action || undefined,
      fromAt,
      toAt,
      beforeSeq,
      limit: PAGE_SIZE,
    })
      .then((items) => {
        if (active) setEvents(items);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(errorMessage(error));
        toastError(error);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [targetType, targetId, action, fromAt, toAt, beforeSeq, reload, dateError]);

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

  const resetPagination = () => setCursors([]);
  const clearFilters = () => {
    setTargetType('');
    setProfileId('');
    setAction('');
    setFromDate('');
    setToDate('');
    setCursors([]);
  };

  return (
    <div className="content-container">
      <PageHeader eyebrow="SECURITY AUDIT" title="操作日志"
        description="追踪本机关键操作与资源变更，所有详情均已脱敏，日志只读且不可修改。"
        actions={
          <button type="button" className="button" onClick={() => setReload((value) => value + 1)}
            disabled={loading || Boolean(dateError)}>
            <Icon name="activity" size={14} />{loading ? '读取中…' : '刷新'}
          </button>
        } />

      <section className="surface-card audit-filter-bar" aria-label="日志筛选条件">
        <label className="field audit-filter-field audit-filter-type">
          <span>资源类型</span>
          <select className="select" aria-label="日志资源类型" value={targetType}
            onChange={(event) => {
              setTargetType(event.target.value as LocalAuditTargetType | '');
              setProfileId('');
              resetPagination();
            }}>
            <option value="">全部资源</option>
            {LOCAL_AUDIT_TARGET_TYPES.map((type) => (
              <option key={type} value={type}>{TARGET_LABELS[type]}</option>
            ))}
          </select>
        </label>
        <label className="field audit-filter-field audit-filter-profile">
          <span>环境</span>
          <select className="select" aria-label="日志环境" value={profileId}
            onChange={(event) => {
              setProfileId(event.target.value);
              if (event.target.value) setTargetType('profile');
              resetPagination();
            }}>
            <option value="">全部环境</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>{profile.name}</option>
            ))}
          </select>
        </label>
        <label className="field audit-filter-field audit-filter-action">
          <span>操作</span>
          <select className="select" aria-label="日志操作" value={action}
            onChange={(event) => { setAction(event.target.value); resetPagination(); }}>
            <option value="">全部操作</option>
            {ACTION_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label className="field audit-filter-field audit-filter-date">
          <span>开始日期</span>
          <input className="input" type="date" aria-label="日志开始日期" value={fromDate}
            max={toDate || undefined}
            onChange={(event) => { setFromDate(event.target.value); resetPagination(); }} />
        </label>
        <label className="field audit-filter-field audit-filter-date">
          <span>结束日期</span>
          <input className="input" type="date" aria-label="日志结束日期" value={toDate}
            min={fromDate || undefined}
            onChange={(event) => { setToDate(event.target.value); resetPagination(); }} />
        </label>
        <div className="audit-filter-reset">
          <button type="button" className="button small" disabled={!hasFilters} onClick={clearFilters}>
            清除筛选
          </button>
        </div>
      </section>
      {dateError && <p className="form-error audit-date-error" role="alert">{dateError}</p>}

      <div className="security-banner">
        <Icon name="shield" size={16} />
        <span>不包含密码、Cookie、令牌或 URL 查询参数，仅用于本地安全审计。</span>
        <span className="audit-count">本页 {events.length} 条记录</span>
      </div>

      <section className="surface-card table-card">
        <div className="table-scroll"><table className="data-table">
          <thead><tr><th>时间</th><th>操作</th><th>资源</th><th>对象</th><th>详情</th></tr></thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.seq}>
                <td className="time-cell">{formatTime(event.at)}</td>
                <td><div className="action-cell"><span className="action-icon"><Icon name="activity" size={13} /></span><div><strong>{ACTION_LABELS[event.action] ?? event.action}</strong><small>{event.action}</small></div></div></td>
                <td><span className="type-badge">{TARGET_LABELS[event.targetType]}</span></td>
                <td className="target-cell">{targetName(event)}</td>
                <td className="detail-cell">{event.detail ? JSON.stringify(event.detail) : '—'}</td>
              </tr>
            ))}
            {loading && <tr><td colSpan={5}><div className="table-empty"><span className="loading-spinner" /><p>正在读取操作记录…</p></div></td></tr>}
            {!loading && dateError && <tr><td colSpan={5}><div className="table-empty"><Icon name="scroll" size={26} /><p>请先修正日期范围，再查询操作记录。</p></div></td></tr>}
            {!loading && !dateError && loadError && (
              <tr><td colSpan={5}><div className="table-empty audit-error-state"><Icon name="alert" size={26} /><p>{loadError}</p>
                <button type="button" className="button small" onClick={() => setReload((value) => value + 1)}>重试</button>
              </div></td></tr>
            )}
            {!loading && !dateError && !loadError && events.length === 0 && (
              <tr><td colSpan={5}><div className="table-empty"><Icon name="scroll" size={26} /><p>暂无匹配的操作记录</p></div></td></tr>
            )}
          </tbody>
        </table></div>
        <div className="table-footer"><span>每页最多 {PAGE_SIZE} 条 · 按时间倒序</span><div className="pagination">
          <button type="button" className="button small" disabled={cursors.length === 0 || loading} onClick={() => setCursors((items) => items.slice(0, -1))}>上一页</button>
          <span>第 {cursors.length + 1} 页</span>
          <button type="button" className="button small" disabled={events.length < PAGE_SIZE || loading} onClick={() => { const last = events[events.length - 1]; if (last) setCursors((items) => [...items, last.seq]); }}>下一页</button>
        </div></div>
      </section>
    </div>
  );
}
