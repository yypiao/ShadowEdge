import { useEffect, useState } from 'react';
import type { ProxyCredential, ProxyCredentialInput } from '@shadowedge/core';
import { toastError, useStore } from '../store.js';
import { ProxyCheckControl } from './ProxyCheckControl.js';

interface Props {
  proxy?: ProxyCredential;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function ProxyEditorDialog({ proxy, onClose, onSaved }: Props) {
  const [label, setLabel] = useState(proxy?.label ?? '');
  const [protocol, setProtocol] = useState<'http' | 'socks5'>(proxy?.protocol === 'socks5' ? 'socks5' : 'http');
  const [host, setHost] = useState(proxy?.host ?? '');
  const [port, setPort] = useState(proxy?.port ?? 1080);
  const [username, setUsername] = useState(proxy?.username ?? '');
  const [password, setPassword] = useState('');
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [secretLoading, setSecretLoading] = useState(Boolean(proxy));
  const [draftId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    setPasswordTouched(false);
    if (!proxy) {
      setSecretLoading(false);
      return;
    }
    setSecretLoading(true);
    void window.shadowedge.api['proxy:revealSecret'](proxy.id)
      .then((secret) => { if (active) setPassword(secret ?? ''); })
      .catch((error) => { if (active) toastError(error); })
      .finally(() => { if (active) setSecretLoading(false); });
    return () => { active = false; };
  }, [proxy]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const connectionInput = (): ProxyCredentialInput => ({
    id: proxy?.id ?? draftId,
    label: label.trim(),
    protocol,
    host: host.trim(),
    port,
    username: username.trim() || undefined,
    // 未修改密码时让主进程沿用信封中的原密文，避免读取失败时误清空。
    password: !proxy || passwordTouched ? password : undefined,
    secretRef: proxy?.secretRef,
    stickySession: proxy?.stickySession,
    tags: proxy?.tags ?? [],
  });

  const validConnection = Boolean(label.trim()) && Boolean(host.trim()) &&
    Number.isInteger(port) && port >= 1 && port <= 65535;

  const submit = async () => {
    if (!validConnection || secretLoading) return;
    setBusy(true);
    try {
      const saved = await window.shadowedge.api['proxy:upsert'](connectionInput());
      useStore.getState().clearProxyHealth(saved.id);
      await onSaved();
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
    }
  };

  const input: React.CSSProperties = {
    width: '100%', padding: 9, boxSizing: 'border-box', border: '1px solid #d1d5db', borderRadius: 6,
  };
  const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, marginTop: 12 };

  return (
    <div className="dialog-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }} onClick={() => { if (!busy) onClose(); }}>
      <form className="dialog-panel" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()} onSubmit={(event) => { event.preventDefault(); void submit(); }} style={{ width: 480, maxHeight: '90vh', overflow: 'auto', padding: 24, borderRadius: 12, background: '#fff' }}>
        <h3 style={{ marginTop: 0 }}>{proxy ? '编辑代理' : '新建代理'}</h3>
        <label style={labelStyle}>名称
          <input aria-label="代理名称" required autoFocus style={input} value={label} onChange={(event) => setLabel(event.target.value)} />
        </label>
        <label style={labelStyle}>协议
          <select aria-label="代理协议" style={input} value={protocol} onChange={(event) => setProtocol(event.target.value === 'socks5' ? 'socks5' : 'http')}>
            <option value="http">HTTP</option><option value="socks5">SOCKS5</option>
          </select>
        </label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: 10 }}>
          <label style={labelStyle}>主机
            <input aria-label="代理主机" required style={input} value={host} onChange={(event) => setHost(event.target.value)} />
          </label>
          <label style={labelStyle}>端口
            <input aria-label="代理端口" required type="number" min={1} max={65535} style={input} value={port} onChange={(event) => setPort(event.target.valueAsNumber)} />
          </label>
        </div>
        <label style={labelStyle}>用户名（可选）
          <input aria-label="代理用户名" style={input} value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="off" />
        </label>
        <label style={labelStyle}>密码（明文可见）
          <input aria-label="代理密码" type="text" style={input} value={password} onChange={(event) => { setPassword(event.target.value); setPasswordTouched(true); }} autoComplete="off" />
        </label>
        <ProxyCheckControl
          ariaLabel="全量检测当前代理"
          resetKey={`${protocol}\0${host}\0${port}\0${username}\0${passwordTouched ? password : 'stored-secret'}`}
          disabled={!validConnection || busy || secretLoading}
          check={() => window.shadowedge.api['proxy:checkDraft'](connectionInput())}
        />
        {secretLoading && <div className="form-hint" role="status">正在读取已保存的代理凭据…</div>}
        <div style={{ marginTop: 16, padding: 12, background: '#f8fafc', borderRadius: 8, color: '#475569', fontSize: 12 }}>
          前置代理请在环境中分别为主代理和备用代理配置。
        </div>
        <div className="dialog-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 }}>
          <button type="button" onClick={onClose} disabled={busy}>取消</button>
          <button aria-label={proxy ? '保存代理修改' : '创建代理'} type="submit" disabled={busy || !validConnection || secretLoading}>{busy ? '保存中…' : '保存'}</button>
        </div>
      </form>
    </div>
  );
}
