import type { ClashVergeNode, ProxyCredential, Uuid } from '@shadowedge/core';
import type { CSSProperties } from 'react';
import { useStore } from '../store.js';
import { ProxySelect } from './ProxySelect.js';

interface Props {
  ariaLabel: string;
  value: string;
  exitId?: Uuid;
  proxies: ProxyCredential[];
  clashNodes: ClashVergeNode[];
  clashLoading: boolean;
  style: CSSProperties;
  onChange: (id: string) => void;
  keepValue?: string;
  keepLabel?: string;
  showCheck?: boolean;
}

/** 前置属于环境链路；本地代理、手动节点与 Clash 独立线路均可按环境搭配。 */
export function UpstreamProxySelect({
  ariaLabel, value, exitId, proxies, clashNodes, clashLoading, style, onChange,
  keepValue, keepLabel, showCheck,
}: Props) {
  return (
    <ProxySelect
      ariaLabel={ariaLabel}
      value={value}
      proxies={proxies}
      clashNodes={clashNodes}
      clashLoading={clashLoading}
      onChange={(id) => {
        if (id === exitId) {
          useStore.getState().toast('warn', '前置代理不能与出口代理相同');
          return;
        }
        onChange(id);
      }}
      style={style}
      directLabel="不指定前置代理"
      excludeId={exitId}
      keepValue={keepValue}
      keepLabel={keepLabel}
      showCheck={showCheck}
    />
  );
}
