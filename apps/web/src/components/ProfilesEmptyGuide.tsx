import { useRef, useState } from 'react';
import { BRAND } from '../lib/brand.js';

interface ProfilesEmptyGuideProps {
  onOpenCreate: () => void;
  onOpenPurchase: () => void;
}

interface HotDeviceItem {
  id: string;
  name: string;
  desc: string;
  price: string;
  originalPrice: string;
}

const HOT_DEVICES: readonly HotDeviceItem[] = [
  {
    id: 'hk-cloud',
    name: '中国香港设备',
    desc: '主流公有云服务器资源，适用于中国卖家店铺日常运营',
    price: '49.00',
    originalPrice: '69.00',
  },
  {
    id: 'us-silicon',
    name: '美国硅谷设备',
    desc: '美国注册公司主体位于美国西部首选设备，网络隐匿性好稳定性高',
    price: '49.00',
    originalPrice: '69.00',
  },
  {
    id: 'us-virginia',
    name: '美国弗吉尼亚设备',
    desc: '静态住宅 IP 网络地址固定不变，适配绝大多数跨境电商出海场景',
    price: '83.30',
    originalPrice: '98.00',
  },
];

const GUIDE_ITEMS: ReadonlyArray<{ title: string; answer: string }> = [
  {
    title: `一文读懂如何使用${BRAND.browserNameZh}`,
    answer: '先点击「添加店铺」创建专属隔离环境，再为店铺绑定平台托管设备或自有/Clash 代理，点击启动即可在独立指纹环境中安全运营。',
  },
  {
    title: '店铺启动失败 / 访问店铺失败常见原因',
    answer: '请先在「设备管理」中点击「测速」确认出口 IP 可达，并确保本机已通过客户端打开工作台（非纯网页模式）。',
  },
  {
    title: '如何从本机 Clash 批量导入并去重代理节点',
    answer: '进入左侧「设备管理」页面，点击右上角「从本机 Clash 导入」，勾选或全选节点即可批量 AES-256-GCM 加密同步至云端并自动去重。',
  },
  {
    title: '如何查看与管理二步验证（2FA）密钥验证码',
    answer: '在店铺编辑或右侧详情抽屉的「账号凭据」中录入 TOTP 密钥，登录店铺时可自动生成 6 位动态验证码并安全回填。',
  },
  {
    title: '如何限制成员查看密码或代填二步验证',
    answer: '前往「环境授权与租约」按成员角色分配店铺权限，操作员仅可在授权环境中自动回填登录，无法导出明文密码。',
  },
  {
    title: '如何购买并绑定平台托管设备',
    answer: '点击下方任意热门设备的「立即选择」或右上角「购买托管 IP」，下单后即可在添加或编辑店铺时直接选用。',
  },
];

function ServerStackIcon() {
  return (
    <svg width="46" height="46" viewBox="0 0 48 48" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <defs>
        <linearGradient id="se-srv-top" x1="8" y1="6" x2="40" y2="20" gradientUnits="userSpaceOnUse">
          <stop stopColor="#a5b4fc" />
          <stop offset="1" stopColor="#6366f1" />
        </linearGradient>
        <linearGradient id="se-srv-body" x1="10" y1="14" x2="38" y2="44" gradientUnits="userSpaceOnUse">
          <stop stopColor="#818cf8" stopOpacity="0.92" />
          <stop offset="1" stopColor="#4f46e5" stopOpacity="0.88" />
        </linearGradient>
      </defs>
      <ellipse cx="24" cy="13" rx="14" ry="5.5" fill="url(#se-srv-top)" />
      <path d="M10 13v8c0 3 6.3 5.5 14 5.5s14-2.5 14-5.5v-8c0 3-6.3 5.5-14 5.5S10 16 10 13Z" fill="url(#se-srv-body)" />
      <path d="M10 23v8c0 3 6.3 5.5 14 5.5s14-2.5 14-5.5v-8c0 3-6.3 5.5-14 5.5S10 26 10 23Z" fill="url(#se-srv-body)" opacity="0.82" />
      <path d="M10 33v6c0 3 6.3 5.5 14 5.5s14-2.5 14-5.5v-6c0 3-6.3 5.5-14 5.5S10 36 10 33Z" fill="url(#se-srv-body)" opacity="0.65" />
    </svg>
  );
}

export function ProfilesEmptyGuide({ onOpenCreate, onOpenPurchase }: ProfilesEmptyGuideProps) {
  const guideRef = useRef<HTMLDivElement | null>(null);
  const [openGuideIdx, setOpenGuideIdx] = useState<number | null>(0);

  const scrollToGuide = () => {
    setOpenGuideIdx(0);
    guideRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 上半区：什么是店铺 + 3步上手流程 */}
      <section className="surface-card" style={{ padding: '24px 26px', display: 'flex', flexDirection: 'column', gap: 20 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 750, color: 'var(--ink-1)' }}>什么是店铺？</h2>
          <p style={{ margin: '10px 0 14px', fontSize: 13, lineHeight: 1.65, color: 'var(--ink-2)' }}>
            店铺的安全运营除了需要配置「代理 / 设备」以外，还需要添加专属运营环境，即「店铺」。在该店铺环境下无论何时、何地使用，指纹与代理链路都保持一致，可以放心、安全地进行店铺运营。
          </p>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 7, fontSize: 13, color: 'var(--ink-2)' }}>
            <li style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 6, height: 6, borderRadius: 999, background: 'var(--cyan)', flexShrink: 0 }} />
              <span><strong style={{ color: 'var(--ink-1)' }}>多平台适配</strong> - 亚马逊、TikTok Shop、eBay、Etsy、沃尔玛、Temu 等全电商平台支持管理</span>
            </li>
            <li style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 6, height: 6, borderRadius: 999, background: 'var(--cyan)', flexShrink: 0 }} />
              <span><strong style={{ color: 'var(--ink-1)' }}>环境隔离</strong> - 每个店铺之间指纹、Cookie 与网络完全隔离，跨机复用不变脸，可安全使用</span>
            </li>
            <li style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 6, height: 6, borderRadius: 999, background: 'var(--cyan)', flexShrink: 0 }} />
              <span><strong style={{ color: 'var(--ink-1)' }}>灵活授权</strong> - 可根据需要授权店铺给团队成员，实时租约防双开，未授权成员无法使用店铺</span>
            </li>
          </ul>
          <div style={{ display: 'flex', gap: 10, marginTop: 18, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-cta" onClick={onOpenCreate}>
              ＋ 添加店铺
            </button>
            <button type="button" className="btn" onClick={scrollToGuide}>
              查看店铺指南
            </button>
          </div>
        </div>

        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 18,
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: 16,
          }}
        >
          {[
            {
              step: '01',
              title: '第一步：添加店铺',
              desc: '填写平台与登录账号密码，访问店铺时自动回填账密，保证账号加密传输。',
            },
            {
              step: '02',
              title: '第二步：购买设备 / 配置代理',
              desc: '购买前可参考下方热门设备，也可在「设备管理」中绑定自有代理或导入本机 Clash。',
            },
            {
              step: '03',
              title: '第三步：团队管理',
              desc: '支持分配不同成员管理店铺，实时租约防多端双开，支持管理者查看各类操作日志。',
            },
          ].map((item) => (
            <div
              key={item.step}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 12,
                padding: '10px 12px',
                borderRadius: 10,
                background: 'var(--bg-surface-soft)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <span
                className="mono"
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 10,
                  background: 'var(--cyan-soft)',
                  color: 'var(--cyan)',
                  fontWeight: 800,
                  fontSize: 13,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                {item.step}
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--ink-1)' }}>{item.title}</div>
                <div style={{ fontSize: 12, color: 'var(--ink-3)', lineHeight: 1.55, marginTop: 4 }}>{item.desc}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 下半区：热门设备 + 使用指南 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16, alignItems: 'start' }}>
        <section className="surface-card" style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 750 }}>热门设备</h3>
            <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>平台托管静态纯净 IP</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
            {HOT_DEVICES.map((dev) => (
              <div
                key={dev.id}
                style={{
                  padding: '14px 14px 12px',
                  borderRadius: 12,
                  background: 'var(--bg-surface-soft)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--ink-1)' }}>{dev.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--ink-3)', lineHeight: 1.5, marginTop: 5 }}>{dev.desc}</div>
                  </div>
                  <ServerStackIcon />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 'auto', paddingTop: 4 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
                    <span className="mono" style={{ fontSize: 16, fontWeight: 750, color: 'var(--danger)' }}>
                      {dev.price}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--danger)' }}>元/月</span>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', textDecoration: 'line-through' }}>
                      {dev.originalPrice}
                    </span>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={onOpenPurchase}>
                    立即选择
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section
          ref={guideRef}
          className="surface-card"
          style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 750 }}>使用指南</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {GUIDE_ITEMS.map((item, idx) => {
              const expanded = openGuideIdx === idx;
              return (
                <div
                  key={item.title}
                  style={{
                    borderRadius: 8,
                    padding: '6px 8px',
                    background: expanded ? 'var(--bg-surface-soft)' : 'transparent',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setOpenGuideIdx(expanded ? null : idx)}
                    style={{
                      width: '100%',
                      border: 0,
                      background: 'transparent',
                      padding: 0,
                      cursor: 'pointer',
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      fontSize: 12.5,
                      fontWeight: expanded ? 600 : 500,
                      color: expanded ? 'var(--ink-1)' : 'var(--ink-2)',
                    }}
                  >
                    <span style={{ color: 'var(--cyan)', fontSize: 10 }}>●</span>
                    <span>{item.title}</span>
                  </button>
                  {expanded && (
                    <div style={{ fontSize: 12, color: 'var(--ink-3)', lineHeight: 1.55, marginTop: 5, paddingLeft: 14 }}>
                      {item.answer}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
