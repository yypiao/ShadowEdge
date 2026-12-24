import { useEffect, useRef, useState, type FormEvent } from 'react';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { getLocalBridge } from '../lib/bridge.js';
import { BRAND, brandKernelLabel, brandShellLabel } from '../lib/brand.js';
import { BrandLockup, BrandLogo } from './BrandMark.js';
import { BrandTip } from './BrandTip.js';

function getOrCreateBrowserDeviceId(): string {
  const key = 'juejie_web_device_id';
  const existing = localStorage.getItem(key);
  if (existing) return existing;
  const id = crypto.randomUUID();
  localStorage.setItem(key, id);
  return id;
}

export function AuthAirlock() {
  const { apiBaseUrl, setApiBaseUrl, theme, toggleTheme, capabilities, setTokens, pushToast } =
    useConsoleStore();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [serverInput, setServerInput] = useState(apiBaseUrl);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let nodes: Array<{ x: number; y: number; vx: number; vy: number }> = [];
    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      nodes = Array.from({ length: 28 }, () => ({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        vx: (Math.random() - 0.5) * 0.3,
        vy: (Math.random() - 0.5) * 0.3,
      }));
    };
    resize();
    window.addEventListener('resize', resize);

    const draw = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const isLight = document.documentElement.dataset.theme === 'daylight';
      const dot = isLight ? 'rgba(37,99,235,0.52)' : 'rgba(56,189,248,0.45)';
      const lineRGB = isLight ? '79,70,229' : '56,189,248';
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i]!;
        a.x += a.vx;
        a.y += a.vy;
        if (a.x < 0 || a.x > canvas.width) a.vx *= -1;
        if (a.y < 0 || a.y > canvas.height) a.vy *= -1;
        ctx.fillStyle = dot;
        ctx.beginPath();
        ctx.arc(a.x, a.y, isLight ? 2.1 : 1.7, 0, Math.PI * 2);
        ctx.fill();
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j]!;
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          if (dist < 150) {
            ctx.strokeStyle = `rgba(${lineRGB},${(1 - dist / 150) * (isLight ? 0.22 : 0.16)})`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
    };
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError(undefined);
    if (serverInput.trim() !== apiBaseUrl) {
      setApiBaseUrl(serverInput);
    }
    setSubmitting(true);
    try {
      const deviceId = capabilities?.deviceId ?? getOrCreateBrowserDeviceId();
      const platform = capabilities?.platform ?? 'macos';
      const deviceName = capabilities
        ? `${BRAND.browserNameEn} (${capabilities.arch})`
        : `${BRAND.nameEn} Web Console`;

      if (mode === 'register') {
        const res = await cloudApi.register({
          email: email.trim(),
          password,
          displayName: displayName.trim() || email.split('@')[0] || `${BRAND.nameZh}用户`,
        });
        if (res.verificationRequired) {
          pushToast('info', '注册成功，请查收验证邮件后再登录');
          setMode('login');
          return;
        }
        const bundle = await cloudApi.login({
          email: email.trim(),
          password,
          device: { deviceId, name: deviceName, platform },
        });
        setTokens(bundle);
        pushToast('ok', `欢迎加入${BRAND.displayName}指挥台，${bundle.session.user.displayName}`);
      } else {
        const bundle = await cloudApi.login({
          email: email.trim(),
          password,
          device: { deviceId, name: deviceName, platform },
        });
        setTokens(bundle);
        pushToast('ok', `已接入${BRAND.nameZh}云端工作空间 · ${bundle.session.user.displayName}`);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const bridgeOnline = Boolean(getLocalBridge());

  return (
    <div className="airlock-root">
      <canvas
        ref={canvasRef}
        style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
      />

      <header className="topbar" style={{ position: 'relative', zIndex: 10 }}>
        <BrandLockup
          size={36}
          badge="CLOUD DECK"
          subtitle={`${BRAND.consoleSubtitle} · 密钥舱门安全接入`}
        />

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <BrandTip
            title={bridgeOnline ? `${BRAND.engineNameZh}在线` : '纯网页云端访问'}
            desc={
              bridgeOnline
                ? `已通过原生加密通道连接本机${BRAND.kernelNameZh}，登录后即可一键拉起多店铺隔离设备。`
                : `当前在普通浏览器访问，可管理云端资产；启动本地隔离设备请在${BRAND.browserNameZh}中打开。`
            }
            tone={bridgeOnline ? 'ok' : 'warn'}
            placement="bottom"
          >
            <span className={`badge mono ${bridgeOnline ? 'badge-ok' : 'badge-warn'}`}>
              <span className={`led ${bridgeOnline ? 'led-ok' : 'led-amber'}`} />
              {bridgeOnline ? '引擎就绪' : '纯网页模式'}
            </span>
          </BrandTip>

          <BrandTip
            title="切换视觉主题"
            desc="在深邃黑曜石（暗黑）与日光精密（浅色）之间即时切换。"
            placement="bottom"
          >
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleTheme}
              aria-label="切换暗黑或浅色主题"
            >
              <span>{theme === 'obsidian' ? '☾ 暗黑' : '☀ 浅色'}</span>
            </button>
          </BrandTip>
        </div>
      </header>

      <div className="airlock-grid">
        {/* Left: Brand Hero & Real Local Engine Diagnostics */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
          <div>
            <span className="badge badge-ok mono">
              <span className="led led-ok" />
              {BRAND.taglineEn}
            </span>
            <h1
              style={{
                fontSize: 36,
                fontWeight: 800,
                lineHeight: 1.2,
                margin: '14px 0 12px',
                letterSpacing: '-0.03em',
              }}
            >
              全云端协同调度，<br />
              <span
                style={{
                  background: 'linear-gradient(120deg, var(--cyan) 0%, #818cf8 100%)',
                  WebkitBackgroundClip: 'text',
                  WebkitTextFillColor: 'transparent',
                }}
              >
                本地内核级绝对隔离
              </span>
            </h1>
            <p style={{ color: 'var(--ink-2)', maxWidth: 490, margin: 0, lineHeight: 1.75 }}>
              店铺资产、多跳代理链路、团队租约与审计链统一云端托管；每次启动由本机
              <strong style={{ color: 'var(--ink-1)' }}> {BRAND.kernelNameZh} </strong>
              独立进程隔离拉起，账号凭据主进程零明文代填。
            </p>
          </div>

          {/* Branded Pre-flight Diagnostics Panel */}
          <div className="glass-panel" style={{ borderRadius: 15, padding: 17, maxWidth: 510 }}>
            <div
              className="mono"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingBottom: 11,
                marginBottom: 11,
                borderBottom: '1px solid var(--border-subtle)',
                fontSize: 11,
                color: 'var(--ink-2)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <BrandLogo size={18} glow={false} />
                <span>{BRAND.wordmark} ENGINE PRE-FLIGHT</span>
              </span>
              <span
                className={`badge ${bridgeOnline ? 'badge-ok' : 'badge-warn'}`}
                style={{ fontSize: 10, padding: '1px 7px' }}
              >
                <span className={`led ${bridgeOnline ? 'led-ok' : 'led-amber'}`} />
                {bridgeOnline ? 'READY' : 'WEB-ONLY'}
              </span>
            </div>

            <div className="mono" style={{ display: 'flex', flexDirection: 'column', gap: 9, fontSize: 11.5 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ color: 'var(--ink-3)' }}>[01] LOCAL ENGINE</span>
                <span style={{ color: 'var(--ink-1)' }}>
                  {capabilities
                    ? `${brandShellLabel(capabilities.shellKind)} v${capabilities.bridgeVersion}`
                    : '未检测到本地引擎（纯云端管理可用）'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ color: 'var(--ink-3)' }}>[02] SECURITY CORE</span>
                <span style={{ color: capabilities?.kernelReady ? 'var(--ok)' : 'var(--ink-2)' }}>
                  {capabilities?.kernelReady
                    ? `${brandKernelLabel(capabilities.kernelVersion)} [已验签]`
                    : capabilities
                      ? `${BRAND.kernelNameZh}待就绪`
                      : `请在${BRAND.browserNameZh}中启动设备`}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ color: 'var(--ink-3)' }}>[03] CLOUD CONTROL</span>
                <span style={{ color: 'var(--cyan)' }}>{apiBaseUrl}</span>
              </div>
            </div>
          </div>

          {/* Core Security Value Pills */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, maxWidth: 510 }}>
            {[
              { label: '信封加密托管', tip: '代理密码与账号凭据均由服务端独立 DEK 加密落库，网页端永不接触明文。' },
              { label: '原子防双开租约', tip: '团队多人协作自动加锁，防止同一店铺在两台电脑同时打开触发风控。' },
              { label: '登录态云端续传', tip: '关窗自动加密快照上传，断网写入本机 Outbox 队列，联网后无感续传。' },
            ].map((item) => (
              <BrandTip key={item.label} title={item.label} desc={item.tip} placement="top">
                <span className="badge badge-muted" style={{ cursor: 'default' }}>
                  <span className="led led-cyan" />
                  {item.label}
                </span>
              </BrandTip>
            ))}
          </div>
        </section>

        {/* Right: Login / Register Vault Card */}
        <section className="glass-panel" style={{ borderRadius: 18, padding: 28 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 11, marginBottom: 6 }}>
            <BrandLogo size={32} />
            <div>
              <h2 style={{ margin: 0, fontSize: 19, fontWeight: 750 }}>
                {mode === 'login' ? `登录 ${BRAND.displayName}` : `注册 ${BRAND.nameZh} 云端账号`}
              </h2>
              <p style={{ margin: '2px 0 0', fontSize: 11.5, color: 'var(--ink-3)' }}>
                强制联网鉴权 · 端云信封加密保护店铺凭据
              </p>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 4,
              padding: 4,
              borderRadius: 10,
              background: 'var(--bg-surface-soft)',
              margin: '16px 0 18px',
            }}
          >
            <button
              type="button"
              className="btn-sm"
              style={{
                border: 0,
                background: mode === 'login' ? 'var(--bg-surface)' : 'transparent',
                color: mode === 'login' ? 'var(--ink-1)' : 'var(--ink-3)',
                fontWeight: 600,
              }}
              onClick={() => { setMode('login'); setError(undefined); }}
            >
              账号登录
            </button>
            <button
              type="button"
              className="btn-sm"
              style={{
                border: 0,
                background: mode === 'register' ? 'var(--bg-surface)' : 'transparent',
                color: mode === 'register' ? 'var(--ink-1)' : 'var(--ink-3)',
                fontWeight: 600,
              }}
              onClick={() => { setMode('register'); setError(undefined); }}
            >
              新账号注册
            </button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {mode === 'register' && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>成员名称</span>
                <input
                  className="input-field"
                  type="text"
                  placeholder="例如：张三 · 跨境运营"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  required
                />
              </label>
            )}

            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>登录邮箱</span>
              <input
                className="input-field mono"
                type="email"
                placeholder="ops@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>密码</span>
              <input
                className="input-field mono"
                type="password"
                placeholder="请输入登录密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={6}
                required
              />
            </label>

            {error && (
              <div
                role="alert"
                style={{
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: 'var(--danger-soft)',
                  border: '1px solid rgba(244,63,94,0.35)',
                  color: 'var(--danger)',
                  fontSize: 12,
                }}
              >
                {error}
              </div>
            )}

            <button type="submit" disabled={submitting} className="btn btn-cta" style={{ padding: '10px 16px', marginTop: 4 }}>
              {submitting
                ? '正在建立安全会话…'
                : mode === 'login'
                  ? `验证身份并进入${BRAND.nameZh}指挥台`
                  : '创建账号并接入'}
            </button>
          </form>

          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border-subtle)' }}>
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              style={{ border: 0, background: 'transparent', color: 'var(--ink-3)', fontSize: 11, padding: 0 }}
            >
              {showAdvanced ? '▾ 隐藏云端服务地址' : '▸ 高级：自定义云端控制面地址'}
            </button>
            {showAdvanced && (
              <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                <input
                  className="input-field mono"
                  type="url"
                  value={serverInput}
                  onChange={(e) => setServerInput(e.target.value)}
                  placeholder="http://127.0.0.1:8787"
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setApiBaseUrl(serverInput);
                    pushToast('info', `已切换云端服务地址：${serverInput}`);
                  }}
                >
                  应用
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
