import type { ProxyCredential } from '@shadowedge/core';
import { TeamConfirmDialog } from './TeamConfirmDialog.js';
import { proxySource } from '../pages/proxy-filters.js';
import type { ProxyUsage } from '../pages/proxy-usage.js';

interface Props {
  targets: ProxyCredential[];
  usageByProxy: ReadonlyMap<string, ProxyUsage>;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

function formatResourceNames(names: string[], unit: string): string {
  const visible = names.slice(0, 5).join('、');
  return names.length > 5 ? `${visible} 等 ${names.length} 个${unit}` : visible;
}

export function ProxyDeleteConfirmDialog({ targets, usageByProxy, onClose, onConfirm }: Props) {
  if (targets.length === 0) return null;
  const isBatch = targets.length > 1;
  const single = targets[0]!;
  const environmentNames = [...new Set(targets.flatMap((proxy) => usageByProxy.get(proxy.id)?.environmentNames ?? []))];
  const upstreamLabels = [...new Set(targets.flatMap((proxy) => usageByProxy.get(proxy.id)?.upstreamProxyLabels ?? []))];
  const inUse = environmentNames.length > 0 || upstreamLabels.length > 0;
  const clashCount = targets.filter((proxy) => proxySource(proxy) === 'clash-verge').length;
  const manualCount = targets.length - clashCount;
  const sourceBreakdown = [
    clashCount > 0 ? `本地 Clash ${clashCount} 条` : '',
    manualCount > 0 ? `手动配置 ${manualCount} 条` : '',
  ].filter(Boolean).join('，');

  const title = isBatch
    ? (inUse ? '批量删除正在使用的代理？' : '批量删除代理？')
    : (inUse ? '删除正在使用的代理？' : '删除代理？');
  const confirmLabel = isBatch
    ? (inUse ? `删除 ${targets.length} 条并解除引用` : `删除 ${targets.length} 条代理`)
    : (inUse ? '删除并解除引用' : '删除代理');

  return (
    <TeamConfirmDialog title={title} confirmLabel={confirmLabel} onClose={onClose} onConfirm={onConfirm}>
      {isBatch ? (
        <p>
          确定删除选中的 <strong>{targets.length} 条代理</strong>（{sourceBreakdown}）吗？
          <br />包括：{formatResourceNames(targets.map((item) => item.label), '代理')}。
          <br />代理连接信息和加密密码将被清除，此操作无法撤销。
        </p>
      ) : (
        <p>确定删除代理 <strong>「{single.label}」</strong>吗？代理连接信息和加密密码将被清除，此操作无法撤销。</p>
      )}
      {inUse && <div className="form-message warning">
        <strong>{isBatch ? '所选代理中仍有线路正在被引用，删除后会自动解除关联。' : '该代理仍在被引用，删除后会自动解除关联。'}</strong>
        {environmentNames.length > 0 && <>
          <br />环境：{formatResourceNames(environmentNames, '环境')}。
        </>}
        {upstreamLabels.length > 0 && <>
          <br />旧代理前置：{formatResourceNames(upstreamLabels, '代理')}。
        </>}
        <br />若它是环境的主代理，该环境下次启动时将未配置主代理并可能直连真实网络；备用代理或前置链中的对应节点也会被移除。依赖被删备用出口的固定资源分流规则会一并删除。
        <br />环境、浏览器数据和登录态不会删除；正在运行的环境在下次启动后才使用新配置。请在下次启动前重新检查并配置线路。
      </div>}
    </TeamConfirmDialog>
  );
}
