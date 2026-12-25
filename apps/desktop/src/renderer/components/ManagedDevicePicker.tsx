import { useEffect, useState } from 'react';
import type { AuthSessionInfo, DeviceMarketOrder, DeviceMarketSKU } from '@shadowedge/core';
import { errorMessage, useStore } from '../store.js';
import { Icon } from './Icon.js';

export type ManagedDeviceSelection =
  | { kind: 'existing'; order: DeviceMarketOrder; proxyId: string; region: string }
  | { kind: 'purchase'; sku: DeviceMarketSKU; months: number; autoRenew: boolean };

interface Props {
  platformTag: string;
  customRemaining: number;
  selection: ManagedDeviceSelection | null;
  onChange: (next: ManagedDeviceSelection | null) => void;
  onSwitchToCustom: () => void;
  disabled?: boolean;
}

export function ManagedDevicePicker({
  platformTag,
  customRemaining,
  selection,
  onChange,
  onSwitchToCustom,
  disabled = false,
}: Props) {
  const { profiles } = useStore();
  const [session, setSession] = useState<AuthSessionInfo | undefined | null>(null);
  const [catalog, setCatalog] = useState<DeviceMarketSKU[]>([]);
  const [orders, setOrders] = useState<DeviceMarketOrder[]>([]);
  const [months, setMonths] = useState(1);
  const [autoRenew, setAutoRenew] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const boundProxyIds = new Set(profiles.map((profile) => profile.proxyId).filter(Boolean));
  const idleDevices = orders.flatMap((order) => {
    if (Date.parse(order.expiresAt) <= Date.now()) return [];
    const freeProxyId = order.proxyIds.find((id) => !boundProxyIds.has(id));
    if (!freeProxyId) return [];
    const sku = catalog.find((item) => item.skuCode === order.skuCode);
    return [{
      order,
      proxyId: freeProxyId,
      region: sku?.name ?? order.skuCode,
    }];
  });

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    window.shadowedge.api['auth:getSession'](undefined)
      .then(async (currentSession) => {
        if (cancelled) return;
        setSession(currentSession);
        if (!currentSession) {
          setLoading(false);
          return;
        }
        const plat = platformTag && platformTag !== '通用' ? platformTag : undefined;
        const [skus, orderList] = await Promise.all([
          window.shadowedge.api['deviceMarket:catalog'](plat ? { platform: plat } : undefined),
          window.shadowedge.api['deviceMarket:listOrders'](undefined),
        ]);
        if (cancelled) return;
        setCatalog(skus);
        setOrders(orderList);
        if (skus.length > 0 && !selection) {
          onChange({ kind: 'purchase', sku: skus[0]!, months, autoRenew });
        }
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setSession(undefined);
        setError(errorMessage(err));
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [platformTag]);

  if (loading) {
    return (
      <div className="managed-picker-placeholder">
        正在读取托管设备与推荐套餐…
      </div>
    );
  }

  if (!session) {
    return (
      <div className="managed-login-prompt">
        <div className="managed-login-prompt-head">
          <Icon name="shield" size={18} />
          <div>
            <strong>官方托管设备 · 零配置即开即用</strong>
            <p>系统自动分配独享纯净静态 IP 并锁定匹配地区的指纹，全程防关联、不占用 20 个免费自定义额度。</p>
          </div>
        </div>
        <ul className="managed-benefits-list">
          <li>无需手动填写代理协议、端口、前置链与指纹参数</li>
          <li>出口地理与时区、语言自动对齐，到期前提醒且绝不静默直连</li>
          <li>登录后即可一键选购或绑定名下闲置托管设备</li>
        </ul>
        <div className="managed-login-actions">
          <button
            type="button"
            className="button primary small"
            disabled={disabled}
            onClick={() => useStore.getState().toast('info', '请前往左侧「设置 / 账号同步」登录账号后开通托管设备')}
          >
            登录后开通托管设备
          </button>
          <button
            type="button"
            className="button small"
            disabled={disabled}
            onClick={onSwitchToCustom}
          >
            先使用自定义环境（剩余 {customRemaining} 个免费额度）
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="managed-picker">
      {error && <p className="bit-field-hint" style={{ color: 'var(--danger)' }}>{error}</p>}

      {idleDevices.length > 0 && (
        <div className="managed-subsection">
          <span className="managed-subsection-title">名下闲置已购设备（直接绑定，无需重复付费）</span>
          <div className="managed-sku-grid">
            {idleDevices.map((item) => {
              const selected = selection?.kind === 'existing' && selection.proxyId === item.proxyId;
              return (
                <button
                  key={item.proxyId}
                  type="button"
                  className={`managed-sku-card${selected ? ' selected' : ''}`}
                  disabled={disabled}
                  onClick={() => onChange({ kind: 'existing', ...item })}
                >
                  <div className="managed-sku-top">
                    <strong>{item.region}</strong>
                    <span className="managed-pill idle">闲置可用</span>
                  </div>
                  <small>到期：{new Date(item.order.expiresAt).toLocaleDateString('zh-CN')}</small>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="managed-subsection">
        <div className="managed-subsection-head">
          <span className="managed-subsection-title">一键新购托管设备（系统自动分配 IP 与指纹）</span>
          <div className="managed-term-controls">
            <label>
              <span>时长</span>
              <select
                aria-label="托管设备购买月数"
                value={months}
                disabled={disabled}
                onChange={(event) => {
                  const nextMonths = Number(event.target.value) || 1;
                  setMonths(nextMonths);
                  if (selection?.kind === 'purchase') {
                    onChange({ ...selection, months: nextMonths });
                  }
                }}
              >
                <option value={1}>1 个月</option>
                <option value={3}>3 个月</option>
                <option value={6}>6 个月</option>
                <option value={12}>12 个月</option>
              </select>
            </label>
            <label className="bit-checkbox-row">
              <input
                type="checkbox"
                checked={autoRenew}
                disabled={disabled}
                onChange={(event) => {
                  const nextAuto = event.target.checked;
                  setAutoRenew(nextAuto);
                  if (selection?.kind === 'purchase') {
                    onChange({ ...selection, autoRenew: nextAuto });
                  }
                }}
              />
              <span>自动续费</span>
            </label>
          </div>
        </div>

        {catalog.length === 0 ? (
          <div className="managed-picker-placeholder">当前平台暂无可购托管设备套餐，请切换平台或使用自定义环境。</div>
        ) : (
          <div className="managed-sku-grid">
            {catalog.map((sku) => {
              const selected = selection?.kind === 'purchase' && selection.sku.skuCode === sku.skuCode;
              return (
                <button
                  key={sku.skuCode}
                  type="button"
                  className={`managed-sku-card${selected ? ' selected' : ''}`}
                  disabled={disabled}
                  onClick={() => onChange({ kind: 'purchase', sku, months, autoRenew })}
                >
                  <div className="managed-sku-top">
                    <strong>{sku.name}</strong>
                    <span className="managed-sku-price">¥{(sku.monthlyPriceCents / 100).toFixed(0)}/月</span>
                  </div>
                  <small>{sku.region} · {sku.tier}{sku.description ? ` · ${sku.description}` : ''}</small>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <p className="bit-field-hint info">
        系统将在创建窗口时自动分配独享静态代理并锁定与出口地区一致的指纹画像，无需手动配置任何网络或指纹参数。
      </p>
    </div>
  );
}
