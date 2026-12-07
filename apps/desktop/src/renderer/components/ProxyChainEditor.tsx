import type { ClashVergeNode, ProxyCredential } from '@shadowedge/core';
import { MAX_PROXY_CHAIN_NODES } from '@shadowedge/core/proxy';
import type { CSSProperties } from 'react';
import { UpstreamProxySelect } from './UpstreamProxySelect.js';

interface Props {
  /** 例如“主代理前置”；单节点时保持原 aria-label，兼容既有操作习惯。 */
  ariaPrefix: string;
  exitId?: string;
  upstreamIds: string[];
  proxies: ProxyCredential[];
  clashNodes: ClashVergeNode[];
  clashLoading: boolean;
  style: CSSProperties;
  onChange: (ids: string[]) => void;
  keepValue?: string;
  keepLabel?: string;
}

export function ProxyChainEditor({
  ariaPrefix, exitId, upstreamIds, proxies, clashNodes, clashLoading, style, onChange,
  keepValue, keepLabel,
}: Props) {
  const maxUpstreams = MAX_PROXY_CHAIN_NODES - 1;
  const update = (index: number, id: string): void => {
    const next = [...upstreamIds];
    if (!id) next.splice(index, 1);
    else next[index] = id;
    onChange(next);
  };
  const move = (index: number, offset: -1 | 1): void => {
    const target = index + offset;
    if (target < 0 || target >= upstreamIds.length) return;
    const next = [...upstreamIds];
    [next[index], next[target]] = [next[target]!, next[index]!];
    onChange(next);
  };

  return (
    <div className="proxy-chain-editor">
      <div className="proxy-chain-order-hint">
        流量从编号 1 的入口进入，依次经过后续前置，最后由上方出口代理发出。可上下移动调整顺序。
      </div>
      {upstreamIds.map((upstreamId, index) => {
        const selectLabel = upstreamIds.length === 1
          ? ariaPrefix
          : `${ariaPrefix} ${index + 1}`;
        return (
          <div className="proxy-chain-hop" key={`${index}-${upstreamId}`}>
            <span className="proxy-chain-index" title={index === 0 ? '流量入口' : '前置节点'}>
              {index + 1}
            </span>
            <div className="proxy-chain-select">
              <UpstreamProxySelect
                ariaLabel={selectLabel}
                value={upstreamId}
                exitId={exitId}
                excludeIds={upstreamIds.filter((_, otherIndex) => otherIndex !== index)}
                proxies={proxies}
                clashNodes={clashNodes}
                clashLoading={clashLoading}
                onChange={(id) => update(index, id)}
                style={style}
                showCheck={false}
                allowQuickCreate={false}
              />
            </div>
            <div className="proxy-chain-actions">
              <button type="button" className="icon-button" aria-label={`上移${selectLabel}`}
                disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
              <button type="button" className="icon-button" aria-label={`下移${selectLabel}`}
                disabled={index === upstreamIds.length - 1} onClick={() => move(index, 1)}>↓</button>
              <button type="button" className="icon-button danger" aria-label={`移除${selectLabel}`}
                onClick={() => update(index, '')}>×</button>
            </div>
          </div>
        );
      })}
      {upstreamIds.length < maxUpstreams && (
        <UpstreamProxySelect
          ariaLabel={`添加${ariaPrefix}`}
          value=""
          exitId={exitId}
          excludeIds={upstreamIds}
          proxies={proxies}
          clashNodes={clashNodes}
          clashLoading={clashLoading}
          onChange={(id) => { if (id) onChange([...upstreamIds, id]); }}
          style={style}
          directLabel="＋ 添加前置代理节点"
          keepValue={keepValue}
          keepLabel={keepLabel}
          showCheck={false}
        />
      )}
      {upstreamIds.length >= maxUpstreams && (
        <p className="form-hint">每条链路最多 {MAX_PROXY_CHAIN_NODES} 个节点（含出口）。</p>
      )}
    </div>
  );
}
