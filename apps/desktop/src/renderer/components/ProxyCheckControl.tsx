import { useEffect, useRef, useState } from 'react';
import type { ProxyHealth } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { errorMessage } from '../store.js';

interface Props {
  /** 同时作为可访问名称，便于区分主代理、备用代理与前置节点。 */
  ariaLabel: string;
  /** 所选链路或草稿字段变化时作废旧结果，避免把旧 IP 的状态套到新配置上。 */
  resetKey: string;
  check: () => Promise<ProxyHealth>;
  disabled?: boolean;
}

type CheckResult =
  | { kind: 'health'; health: ProxyHealth }
  | { kind: 'error'; message: string };

function riskLabel(health: ProxyHealth): string {
  if (!health.risk) return '风险未确认';
  return {
    clear: '风险较低',
    caution: '风险需注意',
    high: '高风险',
    unknown: '风险未确认',
  }[health.risk.status];
}

function healthText(health: ProxyHealth): string {
  if (!health.reachable) return `连接不可用${health.error ? `：${health.error}` : ''}`;
  const location = [health.geo?.country, health.geo?.city].filter(Boolean).join(' · ');
  const latency = health.latencyMs === undefined ? '' : ` · ${(health.latencyMs / 1000).toFixed(1)}s`;
  return `可用 · 出口 ${health.exitIp ?? '未获取'}${location ? ` · ${location}` : ''} · ${riskLabel(health)}${latency}`;
}

export function ProxyCheckControl({ ariaLabel, resetKey, check, disabled = false }: Props) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<CheckResult>();
  const requestVersion = useRef(0);
  const checkRef = useRef(check);
  checkRef.current = check;

  useEffect(() => {
    requestVersion.current += 1;
    setChecking(false);
    setResult(undefined);
  }, [resetKey]);

  const run = async () => {
    const version = ++requestVersion.current;
    setChecking(true);
    setResult(undefined);
    try {
      const health = await checkRef.current();
      if (requestVersion.current !== version) return;
      setResult({ kind: 'health', health });
    } catch (error) {
      if (requestVersion.current !== version) return;
      setResult({ kind: 'error', message: errorMessage(error) });
    } finally {
      if (requestVersion.current === version) setChecking(false);
    }
  };

  const unhealthy = result?.kind === 'error' ||
    (result?.kind === 'health' && !result.health.reachable);
  const risky = result?.kind === 'health' && result.health.reachable &&
    (result.health.risk?.status === 'high' || result.health.risk?.status === 'caution');
  const messageClass = result?.kind === 'error' || unhealthy
    ? 'danger'
    : risky ? 'warning' : 'success';

  return (
    <div className="proxy-check-control">
      <button
        type="button"
        className="button small proxy-check-trigger"
        aria-label={ariaLabel}
        aria-busy={checking}
        disabled={disabled || checking}
        title={disabled ? '请先选择或填写有效代理' : '完整检测连通性、出口 IP、地区与 IP 风险'}
        onClick={() => void run()}
      >
        {checking ? <span className="loading-spinner proxy-check-spinner" aria-hidden="true" /> : <Icon name="activity" size={12} />}
        {checking ? '检测中…' : unhealthy ? '重新检测' : '全量检测'}
      </button>
      {checking && <span className="proxy-check-message pending" role="status">正在探测完整链路，可能需要数十秒…</span>}
      {!checking && !result && <span className="proxy-check-scope">检测连通性、出口 IP、地区与风险</span>}
      {!checking && result?.kind === 'health' && (
        <span className={`proxy-check-message ${messageClass}`} role="status">
          <Icon name={unhealthy || risky ? 'alert' : 'check'} size={13} />
          <span>{healthText(result.health)}</span>
        </span>
      )}
      {!checking && result?.kind === 'error' && (
        <span className="proxy-check-message danger" role="alert">
          <Icon name="alert" size={13} />
          <span>检测失败：{result.message}</span>
        </span>
      )}
    </div>
  );
}
