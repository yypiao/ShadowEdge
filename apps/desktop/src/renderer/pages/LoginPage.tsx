import type { AuthSessionInfo } from '@shadowedge/core';
import junjieMark from '../assets/junjie-mark.png';
import { AuthenticationForm } from '../components/AuthenticationForm.js';
import { Icon } from '../components/Icon.js';
import './login.css';

interface LoginPageProps {
  onAuthenticated: (session: AuthSessionInfo, message: string) => void;
  onUseLocal: () => void;
}

export function LoginPage({ onAuthenticated, onUseLocal }: LoginPageProps) {
  return (
    <div className="login-page">
      <section className="login-brand-panel" aria-label="钧界安全工作空间">
        <div className="login-brand">
          <img src={junjieMark} alt="" />
          <div><strong>钧界</strong><span>JUEJIE</span></div>
        </div>
        <div className="login-brand-content">
          <span className="login-eyebrow">SECURE MULTI-ACCOUNT WORKSPACE</span>
          <h1>让每一个店铺环境<br />独立、稳定、可追溯</h1>
          <p>从浏览器指纹到团队协作，在一个安全工作空间里管理你的跨境业务。</p>
          <ul className="login-benefits">
            <li><Icon name="layers" size={17} /><span>独立浏览器环境与可复现指纹</span></li>
            <li><Icon name="shield" size={17} /><span>敏感凭据加密存储，操作全程留痕</span></li>
            <li><Icon name="globe" size={17} /><span>配置云端同步，离线仍可使用本地数据</span></li>
          </ul>
        </div>
        <div className="login-brand-footer"><span className="online-dot" />为多账号运营团队而设计</div>
      </section>

      <main className="login-main">
        <div className="login-mobile-brand">
          <img src={junjieMark} alt="" /><strong>钧界</strong>
        </div>
        <section className="login-card" aria-label="账号登录">
          <AuthenticationForm variant="page" onAuthenticated={onAuthenticated} />
          <div className="login-local-entry">
            <span>仅需管理本机环境？</span>
            <button type="button" onClick={onUseLocal}>暂不登录，使用本地模式</button>
          </div>
        </section>
        <p className="login-footer">JueJie Desktop · 本地加密保护你的业务数据</p>
      </main>
    </div>
  );
}

export function AuthLoadingScreen() {
  return (
    <div className="auth-state-screen" role="status">
      <img className="auth-state-mark" src={junjieMark} alt="" />
      <span className="loading-spinner" />
      <h1>正在恢复登录状态</h1>
      <p>请稍候，正在安全读取本机会话…</p>
    </div>
  );
}

interface AuthSessionErrorScreenProps {
  message: string;
  onRetry: () => void;
  onUseLocal: () => void;
}

export function AuthSessionErrorScreen({ message, onRetry, onUseLocal }: AuthSessionErrorScreenProps) {
  return (
    <div className="auth-state-screen">
      <img className="auth-state-mark" src={junjieMark} alt="" />
      <section role="alert" className="error-card auth-state-error">
        <h1>无法读取登录状态</h1>
        <p>请重试。本地配置不会因此被删除。</p>
        <pre>{message}</pre>
        <div className="auth-state-actions">
          <button type="button" className="button primary" onClick={onRetry}>重新读取</button>
          <button type="button" className="button" onClick={onUseLocal}>进入本地模式</button>
        </div>
      </section>
    </div>
  );
}
