import { useCallback, useEffect, useState } from 'react';
import type { AuthServerConfig, AuthSessionInfo, PersonalSyncStatus } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError } from '../store.js';

type Mode = 'login' | 'register' | 'forgot' | 'reset' | 'verify';

export function AccountSyncPanel() {
  const [session, setSession] = useState<AuthSessionInfo>();
  const [status, setStatus] = useState<PersonalSyncStatus>();
  const [serverConfig, setServerConfig] = useState<AuthServerConfig>();
  const [serverUrl, setServerUrl] = useState('');
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [restoreKey, setRestoreKey] = useState('');
  const [replaceLocal, setReplaceLocal] = useState(false);

  const refresh = useCallback(async () => {
    const [currentSession, currentStatus, currentServer] = await Promise.all([
      window.shadowedge.api['auth:getSession'](undefined),
      window.shadowedge.api['sync:getStatus'](undefined),
      window.shadowedge.api['auth:getServerConfig'](undefined),
    ]);
    setSession(currentSession);
    setStatus(currentStatus);
    setServerConfig(currentServer);
    setServerUrl(currentServer.url);
  }, []);
  useEffect(() => { void refresh().catch(toastError); }, [refresh]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setMessage('');
    try { await operation(); await refresh(); }
    catch (error) { toastError(error); await refresh().catch(() => undefined); }
    finally { setBusy(false); setPassword(''); }
  };

  const submit = () => run(async () => {
    if (mode === 'login') {
      const loggedIn = await window.shadowedge.api['auth:login']({ email, password });
      setSession(loggedIn); setMessage('登录成功。本地配置已保留，可以立即同步。');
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

  const connectServer = () => run(async () => {
    const configured = await window.shadowedge.api['auth:setServerConfig']({ url: serverUrl });
    const health = await window.shadowedge.api['auth:checkServer'](undefined);
    setServerConfig(configured);
    setServerUrl(configured.url);
    setMessage(`已连接主机 ${health.url}，现在可以登录或同步。`);
  });

  const sync = () => run(async () => {
    if (status?.binding) {
      const result = await window.shadowedge.api['sync:now'](undefined);
      setMessage(`同步完成：上传 ${result.pushed} 项，下载 ${result.pulled} 项${result.conflicts ? `，保留 ${result.conflicts} 项冲突` : ''}。`);
    } else {
      await window.shadowedge.api['configurationBinding:bindCurrentWorkspace'](undefined);
      setMessage('当前本地配置已加密上传并绑定。请立即备份恢复密钥。');
    }
  });

  const restore = () => run(async () => {
    const result = await window.shadowedge.api['sync:restore']({ recoveryKey: restoreKey.trim() || undefined, replaceLocal });
    setMessage(`已从云端恢复 ${result.restored} 项配置。`);
    setReplaceLocal(false);
  });

  return (
    <div className="surface-card settings-card account-sync-card">
      <div className="section-heading"><div><h3 className="section-title">账号与个人配置云同步</h3><p className="section-description">跨设备加密同步环境、代理和自动化配置</p></div><Icon name="shield" size={18} /></div>
      <div className="server-connection">
        <label className="field">账号服务主机地址<input className="input" value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} placeholder="http://192.168.1.10:8787" inputMode="url" /></label>
        <div className="inline-actions"><button type="button" className="button" disabled={busy || !serverUrl.trim()} onClick={() => void connectServer()}>保存并测试连接</button><span className={`status-pill ${serverConfig ? 'success' : 'warning'}`}>{serverConfig ? `当前：${serverConfig.url}` : '正在读取主机配置'}</span></div>
        <p className="form-hint">新电脑填写运行 钧界 服务的主机地址；HTTP 仅用于可信局域网，请勿暴露到公网。切换主机会退出当前账号。</p>
      </div>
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
          <div className="sync-stats"><div><strong>{status?.bindingView?.resourceCounts.profiles ?? 0}</strong><span>本地环境</span></div><div><strong>{status?.bindingView?.resourceCounts.proxies ?? 0}</strong><span>代理</span></div><div><strong>{status?.pendingResources ?? 0}</strong><span>待上传</span></div><div><strong>{status?.conflictCount ?? 0}</strong><span>冲突</span></div></div>
          <div className="sync-meta">变更序列 {status?.latestChangeSeq ?? 0}{status?.lastSyncedAt && ` · 最近同步 ${new Date(status.lastSyncedAt).toLocaleString()}`}</div>
          {status?.lastError && <p role="alert" className="form-message warning">{status.lastError}</p>}
          {status?.bindingView?.blockers.includes('bound-to-other-user') && <p role="alert" className="form-message danger">本地配置已绑定另一个账号，当前账号不会读取或覆盖它。</p>}
          <div className="inline-actions"><button type="button" className="button primary" disabled={busy} onClick={() => void sync()}>{status?.binding ? '立即同步' : '绑定并加密上传当前配置'}</button><button type="button" className="button" disabled={busy} onClick={() => void run(async () => { const result = await window.shadowedge.api['sync:getRecoveryKey'](undefined); setRecoveryKey(result.recoveryKey); })}>查看恢复密钥</button></div>
          {recoveryKey && <div className="recovery-key"><strong>请立即离线备份恢复密钥</strong><code>{recoveryKey}</code><p>它可解开全部云端配置，不是登录密码。遗失后无法在新设备解密。</p></div>}
          <details className="restore-panel"><summary>在新设备恢复 / 用云端版本替换本地</summary><p>云端为空时不会执行。本地已有配置时必须明确勾选确认；建议先使用现有备份功能。</p><input className="input" aria-label="恢复密钥" value={restoreKey} onChange={(event) => setRestoreKey(event.target.value)} placeholder="新设备输入恢复密钥；本机已授权时可留空" /><label className="check-setting"><input type="checkbox" checked={replaceLocal} onChange={(event) => setReplaceLocal(event.target.checked)} /><span>我已备份，并确认用云端配置替换当前本地配置</span></label><button type="button" className="button danger" disabled={busy || !replaceLocal} onClick={() => void restore()}>从云端恢复</button></details>
        </div>
      )}
      {message && <p role="status" className="form-message success">{message}</p>}
      {mode === 'register' && !session && <p className="form-hint">密码至少 6 位。重复注册使用相同响应，不泄露邮箱是否已注册。</p>}
    </div>
  );
}
