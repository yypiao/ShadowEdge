import { useState, type CSSProperties } from 'react';
import type { ClashVergeNode, ProxyCredential } from '@shadowedge/core';
import { DIRECT_PROXY_ID, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { toastError, useStore } from '../store.js';
import { proxyOptionLabel } from './proxy-display.js';
import { ProxyCheckControl } from './ProxyCheckControl.js';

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
  showProtocol?: boolean;
  showCheck?: boolean;
  /** 出口代理已选择的前置；检测出口时按真实双跳链路探测。 */
  checkUpstreamId?: string;
}

export function ProxySelect({
  ariaLabel, value, proxies, clashNodes, clashLoading, onChange, style,
  directLabel = '不使用代理（直连）', directValue = '', keepValue, keepLabel,
  excludeId, showProtocol = true, showCheck = true, checkUpstreamId,
}: Props) {
  const [busy, setBusy] = useState(false);
  const setProxies = useStore((state) => state.setProxies);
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
  return (
    <>
      <select
        aria-label={ariaLabel}
        style={style}
        value={value}
        disabled={busy}
        onChange={(event) => { void change(event.target.value); }}
      >
        {keepValue !== undefined && <option value={keepValue}>{keepLabel ?? '保持不变'}</option>}
        <option value={directValue}>{directLabel}</option>
        {excludeId !== LOCAL_BACKUP_PROXY_ID && (
          <option value={LOCAL_BACKUP_PROXY_ID}>本地代理（系统自动发现）</option>
        )}
        <optgroup label="已添加代理">
          {proxies.filter((proxy) => proxy.id !== excludeId).map((proxy) => (
            <option key={proxy.id} value={proxy.id}>{proxyOptionLabel(proxy, showProtocol)}</option>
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
      {busy && <div style={{ marginTop: 4, color: '#1976d2', fontSize: 11 }}>正在保存节点引用，不会复制订阅凭据…</div>}
      {showCheck && value && value !== DIRECT_PROXY_ID && value !== directValue && value !== keepValue && (
        <ProxyCheckControl
          ariaLabel={`全量检测${ariaLabel}`}
          resetKey={`${value}\0${checkUpstreamId ?? ''}`}
          disabled={busy}
          check={() => window.shadowedge.api['proxy:checkRoute']({
            proxyId: value,
            upstreamId: checkUpstreamId || undefined,
          })}
        />
      )}
    </>
  );
}
