import { useCallback, useEffect, useState } from 'react';
import type { AuthSessionInfo, PersonalSyncStatus } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { AuthenticationForm } from './AuthenticationForm.js';
import { toastError } from '../store.js';

interface AccountSyncPanelProps {
  onAuthenticated?: (session: AuthSessionInfo, message: string) => void;
}

export function AccountSyncPanel({ onAuthenticated }: AccountSyncPanelProps) {
  const [session, setSession] = useState<AuthSessionInfo>();
  const [status, setStatus] = useState<PersonalSyncStatus>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [replaceLocal, setReplaceLocal] = useState(false);

  const refresh = useCallback(async () => {
    const [currentSession, currentStatus] = await Promise.all([
      window.shadowedge.api['auth:getSession'](undefined),
      window.shadowedge.api['sync:getStatus'](undefined),
    ]);
    setSession(currentSession);
    setStatus(currentStatus);
  }, []);
  useEffect(() => { void refresh().catch(toastError); }, [refresh]);
  useEffect(() => window.shadowedge.on['configurationBinding:changed'](() => {
    void refresh().catch(() => undefined);
  }), [refresh]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setMessage('');
    try { await operation(); await refresh(); }
    catch (error) { toastError(error); await refresh().catch(() => undefined); }
    finally { setBusy(false); }
  };

  const authenticated = (nextSession: AuthSessionInfo, loginMessage: string) => {
    setSession(nextSession);
    setMessage(loginMessage);
    onAuthenticated?.(nextSession, loginMessage);
    void refresh().catch(() => undefined);
  };

  const sync = () => run(async () => {
    const result = await window.shadowedge.api['sync:now'](undefined);
    setMessage(`同步完成：上传 ${result.pushed} 项，下载 ${result.pulled} 项；同一项配置以云端版本为准。`);
  });

  const restore = () => run(async () => {
    const result = await window.shadowedge.api['sync:restore']({ replaceLocal });
    setMessage(`已从云端恢复 ${result.restored} 项配置。`);
    setReplaceLocal(false);
  });

  return (
    <div className="surface-card settings-card account-sync-card">
      <div className="section-heading"><div><h3 className="section-title">账号与云同步</h3><p className="section-description">登录后自动同步环境、代理和自动化配置；修改后及时上传，每小时全量对账</p></div><Icon name="shield" size={18} /></div>
      {!session ? (
        <div className="sync-auth">
          <AuthenticationForm onAuthenticated={authenticated} />
        </div>
      ) : (
        <div className="sync-session">
          <div className="sync-account"><div className="workspace-avatar">{session.user.email.slice(0, 1).toUpperCase()}</div><strong>{session.user.email}</strong><span className={`status-pill ${status?.connection === 'ready' ? 'success' : 'warning'}`}>{status?.connection === 'ready' ? '同步可用' : status?.connection === 'conflict' ? '有需要处理的冲突' : status?.connection === 'offline' ? '离线（本地功能可用）' : '仅本地'}</span><button type="button" className="button small" disabled={busy} onClick={() => void run(async () => { await window.shadowedge.api['auth:logout'](undefined); setSession(undefined); })}>退出登录</button></div>
          <div className="sync-stats"><div><strong>{status?.bindingView?.resourceCounts.profiles ?? 0}</strong><span>环境</span></div><div><strong>{status?.bindingView?.resourceCounts.proxies ?? 0}</strong><span>代理</span></div><div><strong>{status?.pendingResources ?? 0}</strong><span>待上传</span></div><div><strong>{status?.conflictCount ?? 0}</strong><span>冲突</span></div></div>
          <div className="sync-meta">{status?.lastSyncedAt ? `最近同步 ${new Date(status.lastSyncedAt).toLocaleString()}` : '尚未完成首次同步'}</div>
          {status?.lastError && <p role="alert" className="form-message warning">{status.lastError}</p>}
          {status?.bindingView?.blockers.includes('bound-to-other-user') && <p role="alert" className="form-message danger">本地缓存仍属于另一个账号，当前账号不会读取或覆盖它。</p>}
          <div className="inline-actions"><button type="button" className="button primary" disabled={busy} onClick={() => void sync()}>立即同步</button></div>
          <p className="form-hint">修改保存后会在后台自动上传；登录、启动及每小时进行全量对账。同一项配置的云端新版本会覆盖本地未上传修改，本地独有配置仍会上传，不会自动删除。</p>
          <details className="restore-panel"><summary>用云端配置替换本机</summary><p>仅在本机数据需要重置时使用。请先停止全部环境；替换后，当前本地配置会被云端版本覆盖。</p><label className="check-setting"><input type="checkbox" checked={replaceLocal} onChange={(event) => setReplaceLocal(event.target.checked)} /><span>我确认用云端配置替换当前本地数据</span></label><button type="button" className="button danger" disabled={busy || !replaceLocal} onClick={() => void restore()}>从云端恢复并替换本机</button></details>
        </div>
      )}
      {message && <p role="status" className="form-message success">{message}</p>}
    </div>
  );
}
