import { useEffect, useState } from 'react';
import { LOCAL_AUDIT_TARGET_TYPES } from '@shadowedge/core/audit';
import type { LocalAuditEvent, LocalAuditTargetType } from '@shadowedge/core/audit';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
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
  'workspace:exportBackup': '导出工作区备份',
  'workspace:restoreBackup': '恢复工作区备份',
  'profileState:checkpoint': '保存登录态版本',
  'profileState:restore': '恢复登录态版本',
  'profileState:upload': '上传云端登录态',
  'profileState:restoreCloud': '恢复云端登录态',
  'profile:switch-site': '切换平台站点',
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
  'account:upsert': '保存账号凭据',
  'account:delete': '账号凭据移入回收站',
  'account:restore': '恢复账号凭据',
  'account:deletePermanently': '永久删除账号凭据',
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
    <div className="content-container">
      <PageHeader eyebrow="SECURITY AUDIT" title="操作日志"
        description="追踪本机关键操作与资源变更，所有详情均已脱敏，日志只读且不可修改。"
        actions={<>
          <select className="select toolbar-select" aria-label="日志资源类型" value={targetType} onChange={(event) => { setTargetType(event.target.value as LocalAuditTargetType | ''); setCursors([]); }}>
            <option value="">全部资源</option>
            {LOCAL_AUDIT_TARGET_TYPES.map((type) => <option key={type} value={type}>{TARGET_LABELS[type]}</option>)}
          </select>
          <button type="button" className="button" onClick={() => setReload((value) => value + 1)} disabled={loading}><Icon name="activity" size={14} />{loading ? '读取中…' : '刷新'}</button>
        </>} />

      <div className="security-banner"><Icon name="shield" size={16} /><span>不包含密码、Cookie、令牌或 URL 查询参数，仅用于本地安全审计。</span><span className="audit-count">{events.length} 条记录</span></div>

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
            {loading && events.length === 0 && <tr><td colSpan={5}><div className="table-empty"><span className="loading-spinner" /><p>正在读取操作记录…</p></div></td></tr>}
            {!loading && events.length === 0 && <tr><td colSpan={5}><div className="table-empty"><Icon name="scroll" size={26} /><p>暂无匹配的操作记录</p></div></td></tr>}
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
