import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { ClashVergeNode, ProxyCredential, ProxyProtocol } from '@shadowedge/core';
import { DIRECT_PROXY_ID, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { errorMessage, toastError, useStore } from '../store.js';
import { proxyLatencyLabel, proxyOptionLabel } from './proxy-display.js';
import { ProxyCheckControl } from './ProxyCheckControl.js';
import { Icon } from './Icon.js';

const CLASH_PREFIX = 'clash-verge-node:';

interface Props {
  ariaLabel: string;
  value: string;
  proxies: ProxyCredential[];
  clashNodes: ClashVergeNode[];
  clashLoading: boolean;
  onChange: (proxyId: string) => void;
  style: CSSProperties;
  directLabel?: string;
  /** 主代理用显式 direct sentinel，避免空值与“未选择”混淆。 */
  directValue?: string;
  /** 批量编辑用额外选项表示“不修改”，与明确清除线路区分。 */
  keepValue?: string;
  keepLabel?: string;
  excludeId?: string;
  excludeIds?: string[];
  showProtocol?: boolean;
  showCheck?: boolean;
  /** 出口代理已选择的前置链；检测出口时按真实完整链路探测。 */
  checkUpstreamId?: string;
  checkUpstreamIds?: string[];
  allowQuickCreate?: boolean;
}

export function ProxySelect({
  ariaLabel, value, proxies, clashNodes, clashLoading, onChange, style,
  directLabel = '不使用代理（直连）', directValue = '', keepValue, keepLabel,
  excludeId, excludeIds = [], showProtocol = true, showCheck = true,
  checkUpstreamId, checkUpstreamIds, allowQuickCreate = true,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [draftId, setDraftId] = useState('');
  const [protocol, setProtocol] = useState<Extract<ProxyProtocol, 'http' | 'socks5'>>('http');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [label, setLabel] = useState('');
  const [quickError, setQuickError] = useState('');
  const [latencyBatch, setLatencyBatch] = useState<{ done: number; total: number }>();
  const quickSavingRef = useRef(false);
  const latencyBatchRunningRef = useRef(false);
  const latencyBatchPending = useRef<Set<string>>(new Set());
  const quickToggleRef = useRef<HTMLButtonElement>(null);
  const quickWasOpenRef = useRef(false);
  const setProxies = useStore((state) => state.setProxies);
  const proxyLatency = useStore((state) => state.proxyLatency);
  const setProxyLatency = useStore((state) => state.setProxyLatency);
  const excluded = new Set([...excludeIds, ...(excludeId ? [excludeId] : [])]);
  const selectableProxies = proxies.filter((proxy) => !excluded.has(proxy.id));
  const upstreamIds = checkUpstreamIds ?? (checkUpstreamId ? [checkUpstreamId] : []);

  useEffect(() => {
    if (quickWasOpenRef.current && !quickOpen) quickToggleRef.current?.focus();
    quickWasOpenRef.current = quickOpen;
  }, [quickOpen]);

  useEffect(() => window.shadowedge.on['proxy:latency']((health) => {
    if (!latencyBatchPending.current.delete(health.proxyId)) return;
    setLatencyBatch((current) => current ? {
      ...current,
      done: Math.min(current.total, current.done + 1),
    } : current);
  }), []);

  const resetQuick = (): void => {
    setQuickOpen(false);
    setDraftId('');
    setHost('');
    setPort('');
    setUsername('');
    setPassword('');
    setLabel('');
    setQuickError('');
  };

  const openQuick = (): void => {
    setDraftId(crypto.randomUUID());
    setQuickError('');
    setQuickOpen(true);
  };

  const change = async (selected: string): Promise<void> => {
    if (!selected.startsWith(CLASH_PREFIX)) {
      onChange(selected);
      return;
    }
    const index = Number(selected.slice(CLASH_PREFIX.length));
    const node = clashNodes[index];
    if (!node) return;
    setBusy(true);
    try {
      const saved = await window.shadowedge.api['clashVerge:selectNode'](node.name);
      const current = useStore.getState().proxies;
      setProxies([...current.filter((proxy) => proxy.id !== saved.id), saved]);
      onChange(saved.id);
      useStore.getState().toast('info', `已添加 Clash 节点「${node.name}」`);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const saveQuick = async (): Promise<void> => {
    if (quickSavingRef.current) return;
    const portNumber = Number(port);
    const trimmedHost = host.trim();
    if (!trimmedHost || /\s/.test(trimmedHost) || !Number.isInteger(portNumber) ||
      portNumber < 1 || portNumber > 65535) {
      setQuickError('请填写有效的代理 IP / 主机和 1–65535 端口');
      return;
    }
    quickSavingRef.current = true;
    setBusy(true);
    setQuickError('');
    try {
      const saved = await window.shadowedge.api['proxy:upsert']({
        id: draftId,
        label: label.trim() || `${trimmedHost}:${portNumber}`,
        protocol,
        host: trimmedHost,
        port: portNumber,
        username: username.trim() || undefined,
        password: password || undefined,
        provider: 'manual',
        tags: [],
      });
      const current = useStore.getState().proxies;
      setProxies([...current.filter((proxy) => proxy.id !== saved.id), saved]);
      useStore.getState().clearProxyHealth(saved.id);
      onChange(saved.id);
      useStore.getState().toast('info', `已保存并选择代理 ${saved.label}`);
      resetQuick();
    } catch (error) {
      setQuickError(errorMessage(error));
    } finally {
      quickSavingRef.current = false;
      setBusy(false);
    }
  };

  const checkAllLatency = async (): Promise<void> => {
    if (latencyBatchRunningRef.current) return;
    // “全部”始终指代理库，不因当前主备/链路排除项或下拉筛选而漏检。
    const ids = proxies.map((proxy) => proxy.id);
    if (ids.length === 0) {
      useStore.getState().toast('info', '暂无可检测的已添加代理', { source: 'profiles' });
      return;
    }
    latencyBatchRunningRef.current = true;
    latencyBatchPending.current = new Set(ids);
    setLatencyBatch({ done: 0, total: ids.length });
    let unavailable = 0;
    let failed = 0;
    try {
      const results = await window.shadowedge.api['proxy:checkMany']({
        proxyIds: ids,
        mode: 'latency',
      });
      for (const result of results) {
        if (result.ok) {
          setProxyLatency(result.value);
          if (!result.value.reachable) unavailable += 1;
        } else {
          failed += 1;
        }
      }
      const level = unavailable > 0 || failed > 0 ? 'warn' : 'info';
      useStore.getState().toast(level,
        `延迟检测完成：${ids.length} 条线路，超时 ${unavailable} 条，检测失败 ${failed} 条`,
        { source: 'profiles' });
    } catch (error) {
      toastError(error);
    } finally {
      latencyBatchRunningRef.current = false;
      latencyBatchPending.current.clear();
      setLatencyBatch(undefined);
    }
  };

  const onQuickKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter') {
      // 按钮自身的 Enter/Space 应由浏览器处理，尤其不能让“取消”变成保存。
      if (event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      event.stopPropagation();
      void saveQuick();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) resetQuick();
    }
  };

  return (
    <div className="proxy-select-field">
      <select
        aria-label={ariaLabel}
        style={style}
        value={value}
        disabled={busy}
        onChange={(event) => void change(event.target.value)}
      >
        {keepValue !== undefined && <option value={keepValue}>{keepLabel ?? '保持不变'}</option>}
        <option value={directValue}>{directLabel}</option>
        {!excluded.has(LOCAL_BACKUP_PROXY_ID) && (
          <option value={LOCAL_BACKUP_PROXY_ID}>本地代理（系统自动发现）</option>
        )}
        <optgroup label="已添加代理">
          {selectableProxies.map((proxy) => (
            <option key={proxy.id} value={proxy.id}>
              {proxyOptionLabel(proxy, showProtocol)}
              {proxyLatency[proxy.id] ? ` · ${proxyLatencyLabel(proxyLatency[proxy.id])}` : ''}
            </option>
          ))}
        </optgroup>
        <optgroup label={clashLoading ? 'Clash Verge 节点读取中…' : '从 Clash Verge 添加（每个环境独立线路）'}>
          {clashNodes.map((node, index) => (
            <option key={`${node.name}-${node.type}`} value={`${CLASH_PREFIX}${index}`}>
              {node.name} · {node.type}
            </option>
          ))}
        </optgroup>
      </select>
      <div className="proxy-select-tools">
        {allowQuickCreate && !quickOpen && (
          <button
            ref={quickToggleRef}
            type="button"
            className="proxy-quick-toggle"
            disabled={busy}
            onClick={openQuick}
          >
            ＋ 直接填写代理 IP / 端口
          </button>
        )}
        {showCheck && (
          <button
            type="button"
            className="proxy-batch-latency-toggle"
            aria-label={`全部延迟检测${ariaLabel}`}
            aria-busy={latencyBatch !== undefined}
            disabled={busy || latencyBatch !== undefined}
            title="并发检测代理库中全部已添加线路，不影响当前编辑"
            onClick={() => void checkAllLatency()}
          >
            {latencyBatch
              ? <span className="loading-spinner proxy-check-spinner" aria-hidden="true" />
              : <Icon name="activity" size={12} />}
            {latencyBatch
              ? `全部检测中… ${latencyBatch.done}/${latencyBatch.total}`
              : '全部延迟检测'}
          </button>
        )}
      </div>
      {latencyBatch && <div className="form-hint proxy-batch-progress" role="status">
        正在检测全部已添加线路，已完成 {latencyBatch.done}/{latencyBatch.total}；检测期间仍可切换代理或编辑环境。新 Clash 节点需先添加。
      </div>}
      {busy && !quickOpen && (
        <div className="form-hint" role="status">正在保存节点引用，不会复制订阅凭据…</div>
      )}
      {quickOpen && (
        <div className="proxy-quick-form" onKeyDown={onQuickKeyDown}>
          <div className="proxy-quick-grid">
            <label className="proxy-quick-protocol">协议
              <select aria-label={`${ariaLabel}快捷协议`} value={protocol}
                disabled={busy}
                onChange={(event) => setProtocol(event.target.value === 'socks5' ? 'socks5' : 'http')}>
                <option value="http">HTTP</option>
                <option value="socks5">SOCKS5</option>
              </select>
            </label>
            <label className="proxy-quick-host">代理 IP / 主机
              <input aria-label={`${ariaLabel}快捷主机`} autoFocus value={host}
                disabled={busy}
                placeholder="例如 203.0.113.10" autoComplete="off" spellCheck={false}
                onChange={(event) => setHost(event.target.value)} />
            </label>
            <label className="proxy-quick-port">端口
              <input aria-label={`${ariaLabel}快捷端口`} value={port} inputMode="numeric"
                disabled={busy}
                placeholder="8080" autoComplete="off"
                onChange={(event) => setPort(event.target.value)} />
            </label>
            <label className="proxy-quick-name">名称（可选）
              <input aria-label={`${ariaLabel}快捷名称`} value={label}
                disabled={busy}
                placeholder="默认使用 IP:端口" autoComplete="off"
                onChange={(event) => setLabel(event.target.value)} />
            </label>
            <div className="proxy-quick-auth">
              <label>用户名（可选）
                <input aria-label={`${ariaLabel}快捷用户名`} value={username}
                  disabled={busy} autoComplete="off"
                  onChange={(event) => setUsername(event.target.value)} />
              </label>
              <label>密码（可选）
                <input aria-label={`${ariaLabel}快捷密码`} type="password" value={password}
                  disabled={busy}
                  autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} />
              </label>
            </div>
          </div>
          <p className="form-hint">点击保存会同时加入代理库并自动选中；名称可留空，密码经系统密钥加密，不会写入环境或日志。</p>
          {quickError && <p className="form-message danger" role="alert">{quickError}</p>}
          <div className="proxy-quick-actions">
            <button type="button" className="button small primary" disabled={busy}
              onClick={() => void saveQuick()}>
              {busy ? '保存中…' : '保存为代理并使用'}
            </button>
            <button type="button" className="button small" disabled={busy} onClick={resetQuick}>取消</button>
          </div>
        </div>
      )}
      {showCheck && value && value !== DIRECT_PROXY_ID && value !== directValue && value !== keepValue && (
        <ProxyCheckControl
          ariaLabel={`全量检测${ariaLabel}`}
          latencyAriaLabel={`延迟检测${ariaLabel}`}
          resetKey={`${value}\0${upstreamIds.join('\0')}`}
          disabled={busy}
          check={() => window.shadowedge.api['proxy:checkRoute']({
            proxyId: value,
            upstreamIds,
          })}
          latencyCheck={() => window.shadowedge.api['proxy:checkRoute']({
            proxyId: value,
            upstreamIds,
            mode: 'latency',
          })}
        />
      )}
    </div>
  );
}
