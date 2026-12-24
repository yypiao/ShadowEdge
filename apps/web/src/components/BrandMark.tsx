import { BRAND } from '../lib/brand.js';

interface BrandLogoProps {
  size?: number;
  glow?: boolean;
  className?: string;
}

/**
 * 品牌官方徽标组件（高锐度矢量护盾 + 四节点隔离准星）。
 * 纯内联 SVG，支持任意尺寸无损缩放与暗黑/浅色双主题自然融合。
 */
export function BrandLogo({ size = 38, glow = true, className }: BrandLogoProps) {
  return (
    <span
      className={`brand-emblem${glow ? ' brand-emblem-glow' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none">
        <defs>
          <radialGradient id="jj-orb" cx="62%" cy="32%" r="72%">
            <stop offset="0%" stopColor="#285889" />
            <stop offset="58%" stopColor="#112744" />
            <stop offset="100%" stopColor="#07101f" />
          </radialGradient>
          <linearGradient id="jj-rim" x1="12" y1="8" x2="52" y2="56" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38bdf8" />
            <stop offset="50%" stopColor="#22d3ee" />
            <stop offset="100%" stopColor="#3b82f6" />
          </linearGradient>
          <radialGradient id="jj-n-top" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="48%" stopColor="#38bdf8" />
            <stop offset="100%" stopColor="#1d74f5" />
          </radialGradient>
          <radialGradient id="jj-n-left" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="48%" stopColor="#5eead4" />
            <stop offset="100%" stopColor="#14b8a6" />
          </radialGradient>
          <radialGradient id="jj-n-right" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="48%" stopColor="#fdba74" />
            <stop offset="100%" stopColor="#f97316" />
          </radialGradient>
          <radialGradient id="jj-n-bottom" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="48%" stopColor="#d8b4fe" />
            <stop offset="100%" stopColor="#a855f7" />
          </radialGradient>
        </defs>
        <circle cx="32" cy="32" r="30.5" fill="url(#jj-orb)" stroke="rgba(148,163,184,0.28)" strokeWidth="1" />
        <path
          d="M32 8.5L51.5 15.2V31.5C51.5 43.2 43.1 51.9 32 56C20.9 51.9 12.5 43.2 12.5 31.5V15.2L32 8.5Z"
          fill="#0f3564"
          fillOpacity="0.88"
          stroke="url(#jj-rim)"
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
        <path d="M32 19L45 32L32 45L19 32Z" stroke="#2563eb" strokeWidth="2.2" strokeOpacity="0.85" />
        <circle cx="32" cy="19.2" r="6.3" fill="url(#jj-n-top)" />
        <circle cx="19.4" cy="32" r="6.3" fill="url(#jj-n-left)" />
        <circle cx="44.6" cy="32" r="6.3" fill="url(#jj-n-right)" />
        <circle cx="32" cy="44.8" r="6.3" fill="url(#jj-n-bottom)" />
        <circle cx="32" cy="32" r="4.3" stroke="#facc15" strokeWidth="1.35" />
        <circle cx="32" cy="32" r="1.4" stroke="#facc15" strokeWidth="1.2" />
        <path
          d="M32 25.8V28.3M32 35.7V38.2M25.8 32H28.3M35.7 32H38.2"
          stroke="#facc15"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

interface BrandLockupProps {
  size?: number;
  subtitle?: string;
  badge?: string;
}

export function BrandLockup({ size = 38, subtitle, badge }: BrandLockupProps) {
  return (
    <div className="brand-lockup">
      <BrandLogo size={size} />
      <div className="brand-lockup-text">
        <div className="brand-lockup-title">
          <span className="brand-title-zh">{BRAND.nameZh}</span>
          <span className="brand-title-en mono">{BRAND.wordmark}</span>
          {badge && <span className="badge badge-cyan mono">{badge}</span>}
        </div>
        {subtitle && <div className="brand-lockup-sub mono">{subtitle}</div>}
      </div>
    </div>
  );
}

const PLATFORM_CLASSES: ReadonlyArray<{ match: RegExp; className: string }> = [
  { match: /tiktok/i, className: 'platform-tiktok' },
  { match: /amazon/i, className: 'platform-amazon' },
  { match: /shopee/i, className: 'platform-shopee' },
  { match: /shopify/i, className: 'platform-shopify' },
  { match: /facebook|meta/i, className: 'platform-meta' },
  { match: /google|youtube/i, className: 'platform-google' },
  { match: /ebay/i, className: 'platform-ebay' },
  { match: /temu|shein/i, className: 'platform-cross' },
];

export function PlatformChip({ platformTag }: { platformTag?: string }) {
  const raw = platformTag?.trim();
  if (!raw) {
    return (
      <span className="platform-chip">
        <span className="platform-dot" />
        <span>通用隔离环境</span>
      </span>
    );
  }
  const found = PLATFORM_CLASSES.find((item) => item.match.test(raw));
  return (
    <span className={`platform-chip ${found?.className ?? 'platform-google'}`}>
      <span className="platform-dot" />
      <span>{raw}</span>
    </span>
  );
}
