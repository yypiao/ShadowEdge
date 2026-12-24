import { useEffect, useState } from 'react';
import type { BoundProfileBrief, BrowserProfile, ProxyBindingRisk, Uuid } from '@shadowedge/core';
import { errorMessage } from '../store.js';

export function ProxyBindProfilesDialog({
  proxyId,
  proxyLabel,
  allProfiles,
  onClose,
  onBound,
}: {
  proxyId: Uuid;
  proxyLabel: string;
  allProfiles: BrowserProfile[];
  onClose: () => void;
  onBound: () => void;
}) {
  const [existing, setExisting] = useState<BoundProfileBrief[]>([]);
  const [selected, setSelected] = useState<Set<Uuid>>(new Set());
  const [pendingRisk, setPendingRisk] = useState<ProxyBindingRisk | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    void window.shadowedge.api['proxy:listBoundProfiles'](proxyId)
      .then((res) => setExisting(res.profiles ?? []))
      .catch((err) => setError(errorMessage(err)));
  }, [proxyId]);

  const toggle = (id: Uuid) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async (acknowledgeRisk: boolean) => {
    if (selected.size === 0) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = await window.shadowedge.api['proxy:bindProfiles']({
        proxyId,
        profileIds: Array.from(selected),
        acknowledgeRisk,
      });
      if (res.ok) {
        onBound();
        onClose();
      }
    } catch (err) {
      const msg = errorMessage(err);
      if (msg.includes('关联风险') && !acknowledgeRisk) {
        setPendingRisk({
          proxyId,
          existingCount: existing.length,
          existingProfiles: existing,
          riskLevel: 'high_association_risk',
          warningMessage: msg,
        });
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="设备绑定店铺">
      <div className="modal" style={{ maxWidth: 560 }}>
        <div className="modal-header">
          <h3>设备绑定店铺 — {proxyLabel}</h3>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="muted">
            当前代理已绑定 <strong>{existing.length}</strong> 家店铺
            {existing.length > 0 ? `（${existing.map((e) => e.name).join('、')}）` : ''}。
            同一代理绑定多家同平台同站点店铺可能触发平台关联风控。
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          {pendingRisk && (
            <div className="alert alert-error" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <strong>高危多店关联风险提示</strong>
              <span>{pendingRisk.warningMessage}</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-primary" disabled={loading} onClick={() => void submit(true)}>
                  我已知晓风险，仍确认绑定
                </button>
                <button type="button" className="btn btn-ghost" onClick={() => setPendingRisk(null)}>
                  取消更换其他代理
                </button>
              </div>
            </div>
          )}
          <div style={{ maxHeight: 260, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 8 }}>
            {allProfiles.map((p) => (
              <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 4px' }}>
                <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                <span>{p.name}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || selected.size === 0}
            onClick={() => void submit(false)}
          >
            {loading ? '绑定中...' : `确定绑定 (${selected.size})`}
          </button>
        </div>
      </div>
    </div>
  );
}
