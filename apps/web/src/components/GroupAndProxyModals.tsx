import { useEffect, useState, type FormEvent } from 'react';
import type { CloudProxy, KernelRuntimeStatus, KernelUpdateState, ProxyProtocol } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { getLocalBridge } from '../lib/bridge.js';
import { BRAND, brandKernelLabel, brandShellLabel } from '../lib/brand.js';
import { BrandLogo } from './BrandMark.js';

const GROUP_COLORS = ['#38bdf8', '#6366f1', '#10b981', '#f59e0b', '#f43f5e', '#a855f7'] as const;

export function GroupManagerModal({ onClose }: { onClose: () => void }) {
  const { groups, pushToast, refreshCloudData } = useConsoleStore();
  const [name, setName] = useState('');
  const [color, setColor] = useState<string>(GROUP_COLORS[0]);
  const [busy, setBusy] = useState(false);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await cloudApi.saveGroup({ name: name.trim(), color, sortOrder: groups.length + 1 });
      setName('');
      pushToast('ok', `已创建云端分组「${name.trim()}」`);
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="管理店铺分组" onClick={onClose}>
      <div className="glass-panel modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>管理云端店铺分组</h3>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form onSubmit={(e) => void handleCreate(e)} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              className="input-field"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="输入新分组名称，如：欧洲主力组"
              required
            />
            <div style={{ display: 'flex', gap: 4 }}>
              {GROUP_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`选择颜色 ${c}`}
                  onClick={() => setColor(c)}
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: 99,
                    background: c,
                    border: color === c ? '2px solid var(--ink-1)' : '2px solid transparent',
                  }}
                />
              ))}
            </div>
            <button type="submit" disabled={busy} className="btn btn-sm btn-cta" style={{ flexShrink: 0 }}>
              添加
            </button>
          </form>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 280, overflowY: 'auto' }}>
            {groups.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 24, color: 'var(--ink-3)', fontSize: 12 }}>
                暂无分组，添加分组后可在店铺主控台按组快速筛选并用于团队分组授权。
              </div>
            ) : (
              groups.map((g) => (
                <div
                  key={g.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '9px 12px',
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-surface)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="led" style={{ background: g.color ?? 'var(--cyan)' }} />
                    <span style={{ fontWeight: 600 }}>{g.name}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={async () => {
                      if (!window.confirm(`删除分组「${g.name}」后，组内环境将变为未分组，确定继续？`)) return;
                      await cloudApi.deleteGroup(g.id);
                      pushToast('info', `已删除分组「${g.name}」`);
                      await refreshCloudData();
                    }}
                  >
                    删除
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function EditProxyModal({ proxy, onClose }: { proxy: CloudProxy; onClose: () => void }) {
  const { pushToast, refreshCloudData } = useConsoleStore();
  const [label, setLabel] = useState(proxy.label);
  const [protocol, setProtocol] = useState<ProxyProtocol>(proxy.protocol);
  const [host, setHost] = useState(proxy.host);
  const [port, setPort] = useState(String(proxy.port));
  const [username, setUsername] = useState(proxy.username ?? '');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const lockedManaged = proxy.source === 'managed' && !proxy.secretVisible;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || lockedManaged) return;
    setSubmitting(true);
    try {
      await cloudApi.upsertProxy({
        id: proxy.id,
        label: label.trim(),
        protocol,
        host: host.trim(),
        port: Number(port),
        username: username.trim() || undefined,
        password: password || undefined,
        provider: proxy.provider,
        externalRef: proxy.externalRef,
        tags: proxy.tags,
        source: proxy.source,
      });
      pushToast('ok', `代理「${label.trim()}」已更新`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label={`编辑代理：${proxy.label}`} onClick={onClose}>
      <div className="glass-panel modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>编辑代理节点</h3>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>
        <form onSubmit={(e) => void handleSubmit(e)} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {lockedManaged && (
            <div style={{ padding: '9px 12px', borderRadius: 10, background: 'var(--warn-soft)', color: 'var(--warn)', fontSize: 12 }}>
              该节点为平台托管加密设备，连接参数与凭据由平台托管保护，不允许手动修改。
            </div>
          )}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>节点名称 *</span>
            <input className="input-field" disabled={lockedManaged} value={label} onChange={(e) => setLabel(e.target.value)} required />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr 90px', gap: 8 }}>
            <select className="input-field mono" disabled={lockedManaged} value={protocol} onChange={(e) => setProtocol(e.target.value as ProxyProtocol)}>
              <option value="socks5">SOCKS5</option>
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
            </select>
            <input className="input-field mono" disabled={lockedManaged} value={host} onChange={(e) => setHost(e.target.value)} required />
            <input className="input-field mono" disabled={lockedManaged} type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} required />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <input className="input-field mono" disabled={lockedManaged} value={username} onChange={(e) => setUsername(e.target.value)} placeholder="用户名（可选）" />
            <input className="input-field mono" disabled={lockedManaged} type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="留空则保持原密码不变" />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
            <button type="button" className="btn" onClick={onClose}>关闭</button>
            {!lockedManaged && (
              <button type="submit" disabled={submitting} className="btn btn-cta">
                {submitting ? '正在保存…' : '保存修改'}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

export function KernelSettingsModal({ onClose }: { onClose: () => void }) {
  const { capabilities, pushToast } = useConsoleStore();
  const [kernelStatus, setKernelStatus] = useState<KernelRuntimeStatus>();
  const [updateState, setUpdateState] = useState<KernelUpdateState>();
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const bridge = getLocalBridge();
    if (!bridge) return;
    void bridge.invoke('kernel:getStatus').then(setKernelStatus).catch(() => undefined);
    void bridge.invoke('kernelUpdate:getState').then(setUpdateState).catch(() => undefined);
    return bridge.subscribe('runtime:kernelUpdate', setUpdateState);
  }, []);

  const handleCheck = async () => {
    const bridge = getLocalBridge();
    if (!bridge || checking) return;
    setChecking(true);
    try {
      const next = await bridge.invoke('kernelUpdate:check');
      setUpdateState(next);
      pushToast(
        'info',
        next.phase === 'available' && next.release
          ? `发现新版本内核：${next.release.releaseVersion}`
          : '当前内核已是最新版本',
      );
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="本地执行引擎与内核维护" onClick={onClose}>
      <div className="glass-panel modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <BrandLogo size={24} glow={false} />
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{BRAND.engineNameZh}与内核维护</h3>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!capabilities ? (
            <div style={{ padding: 14, borderRadius: 10, background: 'var(--warn-soft)', color: 'var(--warn)', fontSize: 12 }}>
              当前在普通浏览器中运行，未连接{BRAND.engineNameZh}。请在{BRAND.browserNameZh}内查看或升级{BRAND.kernelNameZh}。
            </div>
          ) : (
            <>
              <div className="surface-card mono" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--ink-3)' }}>LOCAL ENGINE</span>
                  <span>{brandShellLabel(capabilities.shellKind)} · v{capabilities.bridgeVersion}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--ink-3)' }}>SECURITY CORE</span>
                  <span style={{ color: kernelStatus?.available ? 'var(--ok)' : 'var(--warn)' }}>
                    {kernelStatus?.available ? `${brandKernelLabel(capabilities.kernelVersion)} [已就绪]` : '未就绪'}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--ink-3)' }}>PLATFORM / ARCH</span>
                  <span>{capabilities.platform} · {capabilities.arch}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--ink-3)' }}>UPDATE PHASE</span>
                  <span style={{ color: 'var(--cyan)' }}>{updateState?.phase ?? 'idle'}</span>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" disabled={checking} className="btn btn-cyan" onClick={() => void handleCheck()}>
                  {checking ? '检查中…' : '检查内核更新'}
                </button>
                {updateState?.phase === 'available' && updateState.release && (
                  <button
                    type="button"
                    className="btn btn-cta"
                    onClick={async () => {
                      const bridge = getLocalBridge();
                      if (!bridge || !updateState.release) return;
                      await bridge.invoke('kernelUpdate:download', {
                        releaseVersion: updateState.release.releaseVersion,
                      });
                    }}
                  >
                    下载内核 {updateState.release.releaseVersion}
                  </button>
                )}
                {updateState?.phase === 'ready' && (
                  <button
                    type="button"
                    className="btn btn-cta"
                    onClick={async () => {
                      const bridge = getLocalBridge();
                      if (!bridge) return;
                      await bridge.invoke('kernelUpdate:installPending');
                      pushToast('ok', '内核更新已安装激活');
                    }}
                  >
                    立即安装激活
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
