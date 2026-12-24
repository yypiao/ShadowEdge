import { useState, type ReactNode } from 'react';
import { BrandLogo } from './BrandMark.js';
import { BRAND } from '../lib/brand.js';

export type TipPlacement = 'top' | 'bottom' | 'right' | 'left';
export type TipTone = 'cyan' | 'ok' | 'warn' | 'danger' | 'neutral';

interface BrandTipProps {
  /** 主标题（简短有力） */
  title: string;
  /** 可选补充说明 */
  desc?: string;
  /** 可选快捷键徽标，如 ⌘K */
  kbd?: string;
  /** 语义色调 */
  tone?: TipTone;
  /** 弹出方向 */
  placement?: TipPlacement;
  children: ReactNode;
}

/**
 * 品牌化悬浮提示组件（取代浏览器原生 title 灰框）。
 * 纯 CSS 触发，支持鼠标悬停与键盘 focus-within，带毛玻璃质感、品牌色指示点与快捷键胶囊。
 */
export function BrandTip({
  title,
  desc,
  kbd,
  tone = 'cyan',
  placement = 'top',
  children,
}: BrandTipProps) {
  return (
    <span className={`btip-anchor btip-${placement}`}>
      {children}
      <span className="btip-bubble" role="tooltip">
        <span className="btip-head">
          <span className={`btip-dot btip-dot-${tone}`} />
          <span className="btip-title">{title}</span>
          {kbd && <kbd className="btip-kbd mono">{kbd}</kbd>}
        </span>
        {desc && <span className="btip-desc">{desc}</span>}
      </span>
    </span>
  );
}

interface BrandTipBannerProps {
  storageKey: string;
  badge: string;
  text: string;
  actionLabel?: string;
  onAction?: () => void;
}

/** 顶部轻量品牌引导条（可关闭并记住，用于传达核心安全特性与快捷操作）。 */
export function BrandTipBanner({
  storageKey,
  badge,
  text,
  actionLabel,
  onAction,
}: BrandTipBannerProps) {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === '1';
    } catch {
      return false;
    }
  });

  if (dismissed) return null;

  return (
    <div className="brand-tip-banner" role="note" aria-label={`${BRAND.displayName} 操作提示`}>
      <BrandLogo size={22} glow={false} />
      <span className="badge badge-cyan mono">{badge}</span>
      <span className="brand-tip-banner-text">{text}</span>
      {actionLabel && onAction && (
        <button type="button" className="btn btn-sm btn-cyan" onClick={onAction}>
          {actionLabel}
        </button>
      )}
      <button
        type="button"
        className="brand-tip-dismiss"
        aria-label="隐藏提示"
        onClick={() => {
          setDismissed(true);
          try {
            localStorage.setItem(storageKey, '1');
          } catch {
            // ignore storage errors
          }
        }}
      >
        ×
      </button>
    </div>
  );
}
