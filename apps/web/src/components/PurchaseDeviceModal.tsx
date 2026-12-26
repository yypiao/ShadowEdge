import { useState } from 'react';
import { BRAND } from '../lib/brand.js';
import { useConsoleStore } from '../store.js';
import { BrandLogo } from './BrandMark.js';

export interface CustomDeviceDraftPreset {
  name?: string;
  platformTag?: string;
  timezone?: string;
}

interface PurchaseDeviceModalProps {
  onClose: () => void;
  onSwitchToCustom: (preset: CustomDeviceDraftPreset) => void;
}

interface RegionOption {
  code: string;
  flag: string;
  name: string;
  city: string;
  timezone: string;
  latency: string;
  basePrice: number;
}

const REGIONS: readonly RegionOption[] = [
  { code: 'US', flag: '🇺🇸', name: '美国原生', city: '洛杉矶 / 纽约', timezone: 'America/Los_Angeles', latency: '142 ms', basePrice: 68 },
  { code: 'UK', flag: '🇬🇧', name: '英国原生', city: '伦敦', timezone: 'Europe/London', latency: '158 ms', basePrice: 72 },
  { code: 'JP', flag: '🇯🇵', name: '日本原生', city: '东京', timezone: 'Asia/Tokyo', latency: '52 ms', basePrice: 65 },
  { code: 'SG', flag: '🇸🇬', name: '新加坡', city: '新加坡', timezone: 'Asia/Singapore', latency: '64 ms', basePrice: 62 },
  { code: 'DE', flag: '🇩🇪', name: '德国原生', city: '法兰克福', timezone: 'Europe/Berlin', latency: '165 ms', basePrice: 72 },
  { code: 'HK', flag: '🇭🇰', name: '中国香港', city: '香港', timezone: 'Asia/Hong_Kong', latency: '28 ms', basePrice: 58 },
];

interface LineTier {
  id: 'dedicated-dual' | 'residential-isp' | 'datacenter';
  name: string;
  badge: string;
  desc: string;
  multiplier: number;
  hasBuiltInRelay: boolean;
  hasBackupRail: boolean;
}

const LINE_TIERS: readonly LineTier[] = [
  {
    id: 'dedicated-dual',
    name: '跨境双跳专线设备',
    badge: '推荐 · 双层热备',
    desc: '内置高速中转前置 + 海外纯净住宅出口，并自动配备第二层容灾热备链路，开箱即用。',
    multiplier: 1.45,
    hasBuiltInRelay: true,
    hasBackupRail: true,
  },
  {
    id: 'residential-isp',
    name: '独享静态住宅 ISP',
    badge: '本土店高纯净',
    desc: '运营商直签静态双 ISP 住宅 IP，指纹地理自动对齐，适合 TikTok Shop / Amazon 本土店。',
    multiplier: 1.15,
    hasBuiltInRelay: false,
    hasBackupRail: true,
  },
  {
    id: 'datacenter',
    name: '静态数据中心独享',
    badge: '高性价比',
    desc: '独立静态机房 IP，大带宽低延迟，适合独立站运营、广告投放与社媒矩阵。',
    multiplier: 0.75,
    hasBuiltInRelay: false,
    hasBackupRail: false,
  },
];

const CYCLES = [
  { id: 'month', label: '按月购买', months: 1, discount: 1, tag: '' },
  { id: 'quarter', label: '季度套餐', months: 3, discount: 0.9, tag: '9 折' },
  { id: 'year', label: '年度套餐', months: 12, discount: 0.8, tag: '8 折' },
] as const;

export function PurchaseDeviceModal({ onClose, onSwitchToCustom }: PurchaseDeviceModalProps) {
  const pushToast = useConsoleStore((s) => s.pushToast);
  const [regionCode, setRegionCode] = useState<string>('UK');
  const [tierId, setTierId] = useState<LineTier['id']>('dedicated-dual');
  const [platformTag, setPlatformTag] = useState('tiktok');
  const [cycleId, setCycleId] = useState<(typeof CYCLES)[number]['id']>('month');
  const [quantity, setQuantity] = useState(1);
  const [orderSubmitted, setOrderSubmitted] = useState(false);

  const region = REGIONS.find((r) => r.code === regionCode) ?? REGIONS[0]!;
  const tier = LINE_TIERS.find((t) => t.id === tierId) ?? LINE_TIERS[0]!;
  const cycle = CYCLES.find((c) => c.id === cycleId) ?? CYCLES[0]!;

  const monthlyUnit = Math.round(region.basePrice * tier.multiplier);
  const totalAmount = Math.round(monthlyUnit * cycle.months * cycle.discount * quantity);

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="购买云端托管设备" onClick={onClose}>
      <div className="glass-panel modal-card" style={{ maxWidth: 880 }} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div
          style={{
            padding: '16px 22px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
            <BrandLogo size={30} glow={false} />
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 750 }}>购买平台托管设备</h3>
                <span className="badge badge-cyan mono">MANAGED DEVICE</span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 2 }}>
                一键开通独享静态 IP + 预设隔离指纹，密文云端托管不向操作员暴露代理密码
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        {/* Body */}
        <div className="purchase-grid">
          {/* Left Configurator */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 650, marginBottom: 8 }}>1. 选择目标地区与出口</div>
              <div className="region-grid">
                {REGIONS.map((r) => (
                  <button
                    key={r.code}
                    type="button"
                    className={`sku-card${regionCode === r.code ? ' active' : ''}`}
                    onClick={() => {
                      setRegionCode(r.code);
                      setOrderSubmitted(false);
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontWeight: 650, fontSize: 12.5, whiteSpace: 'nowrap' }}>{r.flag} {r.name}</span>
                      <span className="mono" style={{ fontSize: 10, color: 'var(--ok)', whiteSpace: 'nowrap', flexShrink: 0 }}>{r.latency}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-3)', marginTop: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {r.city} · ¥{r.basePrice}/月起
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 650, marginBottom: 8 }}>2. 选择设备线路规格</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {LINE_TIERS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`sku-card${tierId === t.id ? ' active' : ''}`}
                    style={{ textAlign: 'left' }}
                    onClick={() => {
                      setTierId(t.id);
                      setOrderSubmitted(false);
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 650, fontSize: 13 }}>{t.name}</span>
                      <span className={`badge mono ${t.id === 'dedicated-dual' ? 'badge-cyan' : 'badge-muted'}`}>
                        {t.badge}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--ink-2)', marginTop: 4, lineHeight: 1.5 }}>
                      {t.desc}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>3. 目标业务平台</span>
                <select className="input-field" value={platformTag} onChange={(e) => setPlatformTag(e.target.value)}>
                  <option value="tiktok">TikTok Shop</option>
                  <option value="amazon">Amazon</option>
                  <option value="shopee">Shopee</option>
                  <option value="shopify">Shopify</option>
                  <option value="temu">Temu</option>
                  <option value="custom">通用跨境站点</option>
                </select>
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>4. 购买台数</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={quantity <= 1}
                    onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  >
                    −
                  </button>
                  <span className="mono" style={{ minWidth: 36, textAlign: 'center', fontWeight: 700 }}>
                    {quantity} 台
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={quantity >= 10}
                    onClick={() => setQuantity((q) => Math.min(10, q + 1))}
                  >
                    ＋
                  </button>
                </div>
              </label>
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 650, marginBottom: 8 }}>5. 计费周期</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                {CYCLES.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`sku-card${cycleId === c.id ? ' active' : ''}`}
                    onClick={() => setCycleId(c.id)}
                  >
                    <div style={{ fontWeight: 650, fontSize: 12.5 }}>{c.label}</div>
                    <div className="mono" style={{ fontSize: 11, color: c.tag ? 'var(--ok)' : 'var(--ink-3)', marginTop: 2 }}>
                      {c.tag || '灵活续费'}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right Live Topology & Order Summary */}
          <div className="surface-card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--cyan)' }} className="mono">
              PROVISIONING PREVIEW · 开通预览
            </div>

            {/* Simulated Dual-Layer Topology Preview */}
            <div className="route-matrix">
              <div className="route-rail rail-active">
                <div className="route-rail-head">
                  <span className="route-layer-tag tag-primary mono">L1 主链</span>
                  <div className="route-hops">
                    <span className="route-node node-local mono">本机</span>
                    {tier.hasBuiltInRelay && (
                      <>
                        <span className="route-arrow">➔</span>
                        <span className="route-node node-upstream">{BRAND.nameZh}高速前置</span>
                      </>
                    )}
                    <span className="route-arrow">➔</span>
                    <span className="route-node node-exit-primary">
                      {region.flag} {region.city}独享出口
                    </span>
                  </div>
                </div>
              </div>
              <div className={`route-rail ${tier.hasBackupRail ? 'rail-standby' : 'rail-empty'}`}>
                <div className="route-rail-head">
                  <span className={`route-layer-tag mono ${tier.hasBackupRail ? 'tag-standby' : 'tag-muted'}`}>
                    L2 备链
                  </span>
                  <div className="route-hops">
                    {tier.hasBackupRail ? (
                      <>
                        <span className="route-node node-local mono">本机</span>
                        <span className="route-arrow arrow-amber">➔</span>
                        <span className="route-node node-exit-backup">平台容灾热备出口</span>
                        <span className="route-state-chip mono">自动切换</span>
                      </>
                    ) : (
                      <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>开通后可自由绑定自有备用代理</span>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="mono" style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12, paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: 'var(--ink-3)' }}>配置规格</span>
                <span>{region.flag} {region.name} · {tier.name}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: 'var(--ink-3)' }}>指纹地理对齐</span>
                <span style={{ color: 'var(--cyan)' }}>{region.timezone}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: 'var(--ink-3)' }}>安全托管属性</span>
                <span style={{ color: 'var(--ok)' }}>密文隐藏 · 防泄露</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: 'var(--ink-3)' }}>单台月均</span>
                <span>¥{monthlyUnit} × {quantity} 台</span>
              </div>
            </div>

            <div
              style={{
                marginTop: 'auto',
                padding: '12px 14px',
                borderRadius: 12,
                background: 'var(--bg-surface-soft)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
              }}
            >
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>预估合计（{cycle.label}）</span>
              <span className="mono" style={{ fontSize: 24, fontWeight: 800, color: 'var(--cyan)' }}>
                ¥{totalAmount}
              </span>
            </div>

            {orderSubmitted && (
              <div
                role="status"
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--cyan-soft)',
                  border: '1px solid rgba(56,189,248,0.34)',
                  fontSize: 12,
                  lineHeight: 1.55,
                  color: 'var(--ink-1)',
                }}
              >
                云端收银台与上游 IP 自动采购通道将在商业化迭代直接上线（客户端零升级）。你也可以先点击下方按钮，按此地区与时区立即创建<strong>自定义设备</strong>。
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="btn btn-cta"
                style={{ padding: '10px 14px' }}
                onClick={() => {
                  setOrderSubmitted(true);
                  pushToast('info', '已生成设备采购配置预览；接入支付通道后即可自动开通托管 IP 设备');
                }}
              >
                立即下单开通（¥{totalAmount}）
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  onSwitchToCustom({
                    name: `${region.name} ${platformTag.toUpperCase()} 设备`,
                    platformTag,
                    timezone: region.timezone,
                  });
                }}
              >
                已有自有代理？按此地区创建「自定义设备」
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
