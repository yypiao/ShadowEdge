import { useEffect, useState } from 'react';
import type { DeviceMarketOrder, DeviceMarketSKU } from '@shadowedge/core';
import { errorMessage } from '../store.js';

export function DeviceMarketDialog({
  open,
  onClose,
  onPurchased,
}: {
  open: boolean;
  onClose: () => void;
  onPurchased: () => void;
}) {
  const [platform, setPlatform] = useState('');
  const [catalog, setCatalog] = useState<DeviceMarketSKU[]>([]);
  const [orders, setOrders] = useState<DeviceMarketOrder[]>([]);
  const [months, setMonths] = useState(1);
  const [quantity, setQuantity] = useState(1);
  const [autoRenew, setAutoRenew] = useState(true);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  const load = async (plat = platform) => {
    try {
      const [cat, ord] = await Promise.all([
        window.shadowedge.api['deviceMarket:catalog'](plat ? { platform: plat } : undefined),
        window.shadowedge.api['deviceMarket:listOrders'](undefined),
      ]);
      setCatalog(cat);
      setOrders(ord);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  useEffect(() => {
    if (open) void load(platform);
  }, [open, platform]);

  if (!open) return null;

  const purchase = async (skuCode: string) => {
    setLoading(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const order = await window.shadowedge.api['deviceMarket:purchase']({
        skuCode,
        months,
        quantity,
        autoRenew,
      });
      setNotice(`已开通 ${order.quantity} 台设备，到期时间：${new Date(order.expiresAt).toLocaleDateString('zh-CN')}`);
      onPurchased();
      await load(platform);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="购买托管设备与纯净IP">
      <div className="modal" style={{ maxWidth: 720 }}>
        <div className="modal-header">
          <h3>购买托管设备 / 纯净独享 IP</h3>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <select value={platform} onChange={(e) => setPlatform(e.target.value)}>
              <option value="">全部平台智能推荐</option>
              <option value="tiktok">TikTok Shop 推荐</option>
              <option value="amazon">Amazon 推荐</option>
              <option value="shopee">Shopee / 东南亚推荐</option>
            </select>
            <label>
              月数：
              <input type="number" min={1} max={36} value={months} onChange={(e) => setMonths(Number(e.target.value) || 1)} style={{ width: 64 }} />
            </label>
            <label>
              数量：
              <input type="number" min={1} max={50} value={quantity} onChange={(e) => setQuantity(Number(e.target.value) || 1)} style={{ width: 64 }} />
            </label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} />
              <span>到期自动续费</span>
            </label>
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          {notice && <div className="alert alert-info">{notice}</div>}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            {catalog.map((sku) => (
              <div key={sku.skuCode} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <strong>{sku.name}</strong>
                  <span>¥{(sku.monthlyPriceCents / 100).toFixed(0)}/月</span>
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  区域：{sku.region} · 档位：{sku.tier}
                </div>
                <div className="muted" style={{ fontSize: 12 }}>{sku.description}</div>
                <div style={{ marginTop: 'auto', paddingTop: 6 }}>
                  <button type="button" className="btn btn-primary" disabled={loading} onClick={() => void purchase(sku.skuCode)}>
                    立即购买（¥{((sku.monthlyPriceCents * months * quantity) / 100).toFixed(0)}）
                  </button>
                </div>
              </div>
            ))}
          </div>

          {orders.length > 0 && (
            <div>
              <strong>最近购买记录 ({orders.length})</strong>
              {orders.slice(0, 5).map((o) => (
                <div key={o.id} className="muted" style={{ fontSize: 12, padding: '3px 0' }}>
                  {o.skuCode} × {o.quantity}（{o.months}个月）· 到期 {new Date(o.expiresAt).toLocaleDateString('zh-CN')} · 状态 {o.status}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
