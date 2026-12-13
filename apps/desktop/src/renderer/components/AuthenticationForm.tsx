import { useState, type FormEvent } from 'react';
import type { AuthSessionInfo } from '@shadowedge/core';
import { errorMessage } from '../store.js';

export type AuthMode = 'login' | 'register' | 'forgot' | 'reset' | 'verify';

const LOGIN_SUCCESS_MESSAGE = '登录成功，账号状态已恢复；配置会在后台自动同步。';

const PAGE_COPY: Record<AuthMode, { title: string; description: string }> = {
  login: { title: '欢迎回来', description: '登录后继续使用你的安全工作空间。' },
  register: { title: '创建账号', description: '注册后可在不同设备间同步工作区配置。' },
  forgot: { title: '找回密码', description: '输入注册邮箱，我们会发送密码重置指引。' },
  reset: { title: '设置新密码', description: '粘贴邮件中的重置令牌，并设置新的登录密码。' },
  verify: { title: '验证邮箱', description: '输入注册邮箱中收到的 6 位验证码。' },
};

interface AuthenticationFormProps {
  onAuthenticated: (session: AuthSessionInfo, message: string) => void;
  variant?: 'page' | 'settings';
}

export function AuthenticationForm({ onAuthenticated, variant = 'settings' }: AuthenticationFormProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const changeMode = (next: AuthMode) => {
    if (busy) return;
    setMode(next);
    setError('');
    setMessage('');
  };

  const run = async (operation: () => Promise<string | void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const nextMessage = await operation();
      if (nextMessage) setMessage(nextMessage);
    } catch (nextError) {
      setError(errorMessage(nextError));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      if (mode === 'login') {
        const session = await window.shadowedge.api['auth:login']({ email: email.trim(), password });
        setPassword('');
        onAuthenticated(session, LOGIN_SUCCESS_MESSAGE);
        return;
      }
      if (mode === 'register') {
        const result = await window.shadowedge.api['auth:register']({
          email: email.trim(), displayName: displayName.trim(), password,
        });
        if (result.verificationRequired) {
          setMode('verify');
          return '注册已受理，请查收验证码。';
        }
        setMode('login');
        return '注册已受理。如果这是新账号，现在可以登录。';
      }
      if (mode === 'forgot') {
        await window.shadowedge.api['auth:forgotPassword']({ email: email.trim() });
        setMode('reset');
        return '如果账号存在，重置邮件已发送。请粘贴邮件中的令牌。';
      }
      if (mode === 'verify') {
        await window.shadowedge.api['auth:verifyEmail']({ email: email.trim(), code: code.trim() });
        setMode('login');
        return '邮箱验证完成，请登录。';
      }
      await window.shadowedge.api['auth:resetPassword']({ token: resetToken.trim(), newPassword: password });
      setMode('login');
      setPassword('');
      setResetToken('');
      return '密码已重置，所有旧登录会话已失效，请重新登录。';
    });
  };

  const resendVerification = () => {
    void run(async () => {
      await window.shadowedge.api['auth:resendVerification']({ email: email.trim() });
      return '如果该邮箱需要验证，新的验证码已发送。';
    });
  };

  const submitDisabled = busy
    || (mode === 'register' && (!displayName.trim() || !password))
    || ((mode === 'login' || mode === 'forgot' || mode === 'verify') && !email.trim())
    || ((mode === 'login' || mode === 'register' || mode === 'reset') && !password)
    || (mode === 'verify' && code.trim().length !== 6)
    || (mode === 'reset' && !resetToken.trim());

  const submitLabel = busy
    ? '请稍候…'
    : mode === 'login' ? '登录'
      : mode === 'register' ? '注册账号'
        : mode === 'forgot' ? '发送重置邮件'
          : mode === 'verify' ? '验证邮箱' : '重置密码';

  return (
    <div className={`authentication-form ${variant === 'page' ? 'authentication-form-page' : ''}`}>
      {variant === 'page' && (
        <div className="login-form-heading">
          <h2>{PAGE_COPY[mode].title}</h2>
          <p>{PAGE_COPY[mode].description}</p>
        </div>
      )}
      <div className="segmented auth-mode-tabs" aria-label="账号操作">
        <button type="button" aria-pressed={mode === 'login'} className={mode === 'login' ? 'active' : ''}
          disabled={busy} onClick={() => changeMode('login')}>登录</button>
        <button type="button" aria-pressed={mode === 'register'} className={mode === 'register' ? 'active' : ''}
          disabled={busy} onClick={() => changeMode('register')}>注册</button>
        <button type="button" aria-pressed={mode === 'forgot' || mode === 'reset'}
          className={mode === 'forgot' || mode === 'reset' ? 'active' : ''}
          disabled={busy} onClick={() => changeMode('forgot')}>忘记密码</button>
      </div>
      <form className="auth-form" onSubmit={(event) => void submit(event)} aria-busy={busy}>
        {mode === 'register' && (
          <label className="auth-field">显示名称
            <input className="input" aria-label="显示名称" name="displayName" autoComplete="name"
              required maxLength={80} value={displayName} disabled={busy}
              onChange={(event) => setDisplayName(event.target.value)} placeholder="例如：运营小组" />
          </label>
        )}
        {mode !== 'reset' && (
          <label className="auth-field">邮箱
            <input className="input" aria-label="邮箱" name="email" type="email" autoComplete="email"
              required maxLength={254} value={email} disabled={busy}
              onChange={(event) => setEmail(event.target.value)} placeholder="name@company.com" />
          </label>
        )}
        {mode === 'verify' && (
          <label className="auth-field">邮箱验证码
            <input className="input" aria-label="邮箱验证码" name="code" inputMode="numeric" autoComplete="one-time-code"
              required pattern="[0-9]{6}" maxLength={6} value={code} disabled={busy}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="6 位邮箱验证码" />
          </label>
        )}
        {mode === 'reset' && (
          <label className="auth-field">重置令牌
            <input className="input" aria-label="重置令牌" name="resetToken" autoComplete="off"
              required value={resetToken} disabled={busy}
              onChange={(event) => setResetToken(event.target.value)} placeholder="邮件中的密码重置令牌" />
          </label>
        )}
        {mode !== 'forgot' && mode !== 'verify' && (
          <label className="auth-field">{mode === 'login' ? '密码' : '新密码'}
            <input className="input" aria-label="密码" name="password" type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required minLength={6} maxLength={128} value={password} disabled={busy}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={mode === 'reset' ? '新密码（6–128 位）' : '密码（6–128 位）'} />
          </label>
        )}
        {error && <p role="alert" className="form-message danger auth-form-message">{error}</p>}
        {message && <p role="status" className="form-message success auth-form-message">{message}</p>}
        <button type="submit" className="button primary auth-submit" disabled={submitDisabled}>{submitLabel}</button>
        {mode === 'verify' && (
          <button type="button" className="auth-text-button" disabled={busy || !email.trim()}
            onClick={resendVerification}>没有收到验证码？重新发送</button>
        )}
        {mode === 'login' && (
          <p className="auth-security-hint">凭据经加密存储，登录令牌不会暴露给页面。</p>
        )}
      </form>
    </div>
  );
}
