import { useCallback, useEffect, useState } from 'react';
import type { AuthSessionInfo, PersonalSyncStatus } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError } from '../store.js';

type Mode = 'login' | 'register' | 'forgot' | 'reset' | 'verify';

export function AccountSyncPanel() {
  const [session, setSession] = useState<AuthSessionInfo>();
  const [status, setStatus] = useState<PersonalSyncStatus>();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [resetToken, setResetToken] = useState('');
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
    finally { setBusy(false); setPassword(''); }
  };

  const submit = () => run(async () => {
    if (mode === 'login') {
      const loggedIn = await window.shadowedge.api['auth:login']({ email, password });
      setSession(loggedIn); setMessage('登录成功，账号状态已恢复；配置会在后台自动同步。');
    } else if (mode === 'register') {
      const result = await window.shadowedge.api['auth:register']({ email, displayName, password });
      setMessage(result.verificationRequired ? '注册已受理，请查收验证码。' : '注册已受理。如果这是新账号，现在可以登录。');
      setMode(result.verificationRequired ? 'verify' : 'login');
    } else if (mode === 'forgot') {
      await window.shadowedge.api['auth:forgotPassword']({ email });
      setMessage('如果账号存在，重置邮件已发送。请粘贴邮件中的令牌。'); setMode('reset');
    } else if (mode === 'verify') {
      await window.shadowedge.api['auth:verifyEmail']({ email, code });
      setMessage('邮箱验证完成，请登录。'); setMode('login');
    } else {
      await window.shadowedge.api['auth:resetPassword']({ token: resetToken, newPassword: password });
      setMessage('密码已重置，所有旧登录会话已失效，请重新登录。'); setMode('login');
    }
  });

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
          <div className="segmented" aria-label="账号操作">
            <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>登录</button>
            <button type="button" className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>注册</button>
            <button type="button" className={mode === 'forgot' || mode === 'reset' ? 'active' : ''} onClick={() => setMode('forgot')}>忘记密码</button>
          </div>
          <div className="auth-form">
            {mode === 'register' && <input className="input" aria-label="显示名称" value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder="显示名称" />}
            {mode !== 'reset' && <input className="input" aria-label="邮箱" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="邮箱" />}
            {mode === 'verify' && <input className="input" aria-label="邮箱验证码" inputMode="numeric" maxLength={6} value={code} onChange={(event) => setCode(event.target.value)} placeholder="6 位邮箱验证码" />}
            {mode === 'reset' && <input className="input" aria-label="重置令牌" value={resetToken} onChange={(event) => setResetToken(event.target.value)} placeholder="邮件中的密码重置令牌" />}
            {mode !== 'forgot' && mode !== 'verify' && <input className="input" aria-label="密码" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={6} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={mode === 'reset' ? '新密码（6–128 位）' : '密码（6–128 位）'} />}
            <button type="button" className="button primary" disabled={busy || (!email && mode !== 'reset') || (!password && mode !== 'forgot' && mode !== 'verify') || (mode === 'verify' && code.length !== 6)} onClick={() => void submit()}>
              {busy ? '处理中…' : mode === 'login' ? '登录' : mode === 'register' ? '注册账号' : mode === 'forgot' ? '发送重置邮件' : mode === 'verify' ? '验证邮箱' : '重置密码'}
            </button>
          </div>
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
      {mode === 'register' && !session && <p className="form-hint">密码至少 6 位。重复注册使用相同响应，不泄露邮箱是否已注册。</p>}
    </div>
  );
}
