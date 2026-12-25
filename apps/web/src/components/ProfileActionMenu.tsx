import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CloudProfile } from '@shadowedge/core';

export type WebCacheClearScope = 'all' | 'http' | 'site-data';

export interface ProfileActionMenuProps {
  profile: CloudProfile;
  running: boolean;
  onEdit: (profile: CloudProfile) => void;
  onClone: (profile: CloudProfile) => void;
  onExportProfile: (profile: CloudProfile) => void;
  onExportCookies: (profile: CloudProfile) => void;
  onShare: (profile: CloudProfile) => void;
  onTransfer: (profile: CloudProfile) => void;
  onClearCache: (profile: CloudProfile, scope: WebCacheClearScope) => void;
  onClearCookies: (profile: CloudProfile) => void;
  onDelete: (profile: CloudProfile) => void;
  onDeletePermanent: (profile: CloudProfile) => void;
}

type SubmenuKey = 'cache' | 'delete' | null;

export function ProfileActionMenu({
  profile,
  running,
  onEdit,
  onClone,
  onExportProfile,
  onExportCookies,
  onShare,
  onTransfer,
  onClearCache,
  onClearCookies,
  onDelete,
  onDeletePermanent,
}: ProfileActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [submenu, setSubmenu] = useState<SubmenuKey>(null);
  const [pos, setPos] = useState<{ top: number; left: number; openLeft: boolean }>({
    top: 0,
    left: 0,
    openLeft: true,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const closeMenu = () => {
    setOpen(false);
    setSubmenu(null);
  };

  const toggleMenu = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (open) {
      closeMenu();
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const menuWidth = 216;
    const estimatedHeight = 360;
    let left = rect.right - menuWidth;
    if (left < 12) left = Math.min(rect.left, window.innerWidth - menuWidth - 12);
    if (left + menuWidth > window.innerWidth - 12) left = window.innerWidth - menuWidth - 12;
    let top = rect.bottom + 6;
    if (top + estimatedHeight > window.innerHeight - 12) {
      top = Math.max(12, rect.top - estimatedHeight - 6);
    }
    setPos({ top, left, openLeft: left > 200 });
    setSubmenu(null);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const openedAt = Date.now();
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
        triggerRef.current?.focus();
      }
    };
    const onScroll = (event: Event) => {
      if (Date.now() - openedAt < 200) return;
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      if (target instanceof Node && triggerRef.current && target.contains(triggerRef.current)) {
        closeMenu();
      }
    };
    const onResize = () => closeMenu();
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  const run = (e: React.MouseEvent, action: () => void) => {
    e.stopPropagation();
    closeMenu();
    action();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-sm web-more-trigger${open ? ' active' : ''}`}
        aria-label={`更多操作 ${profile.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="更多操作"
        onClick={toggleMenu}
      >
        ⋮
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          className="web-action-menu"
          role="menu"
          aria-label={`设备 ${profile.name} 更多操作`}
          style={{ top: pos.top, left: pos.left }}
          onClick={(e) => e.stopPropagation()}
        >
          <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onEdit(profile))}>
            <span className="web-action-ico">✎</span>
            <span>修改窗口配置</span>
          </button>
          <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onClone(profile))}>
            <span className="web-action-ico">❐</span>
            <span>克隆窗口</span>
          </button>
          <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onExportProfile(profile))}>
            <span className="web-action-ico">↗</span>
            <span>导出窗口</span>
          </button>
          <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onExportCookies(profile))}>
            <span className="web-action-ico">🍪</span>
            <span>导出Cookie</span>
          </button>
          <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onShare(profile))}>
            <span className="web-action-ico">⇄</span>
            <span>分享窗口与他人共用</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="web-action-item"
            disabled={running}
            title={running ? '请先停止设备后再转移' : undefined}
            onClick={(e) => run(e, () => onTransfer(profile))}
          >
            <span className="web-action-ico">↪</span>
            <span>转移窗口给他人</span>
          </button>

          <div className="web-action-divider" role="separator" />

          <div
            className="web-submenu-wrap"
            onMouseEnter={() => { if (!running) setSubmenu('cache'); }}
            onMouseLeave={() => setSubmenu((curr) => (curr === 'cache' ? null : curr))}
          >
            <button
              type="button"
              role="menuitem"
              className="web-action-item has-sub"
              disabled={running}
              title={running ? '请先停止设备后再清空缓存' : undefined}
              onClick={(e) => {
                e.stopPropagation();
                setSubmenu((curr) => (curr === 'cache' ? null : 'cache'));
              }}
            >
              <span className="web-action-ico">🧹</span>
              <span>清空窗口缓存</span>
              <span className="web-sub-arrow">›</span>
            </button>
            {submenu === 'cache' && !running && (
              <div className={`web-action-submenu${pos.openLeft ? ' open-left' : ' open-right'}`} role="menu">
                <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onClearCache(profile, 'all'))}>
                  <span>清空全部缓存（保留Cookie）</span>
                </button>
                <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onClearCache(profile, 'http'))}>
                  <span>仅清空 HTTP / GPU 缓存</span>
                </button>
                <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onClearCache(profile, 'site-data'))}>
                  <span>仅清空站点数据缓存</span>
                </button>
              </div>
            )}
          </div>

          <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onClearCookies(profile))}>
            <span className="web-action-ico">⊗</span>
            <span>清除窗口Cookie</span>
          </button>

          <div className="web-action-divider" role="separator" />

          <div
            className="web-submenu-wrap"
            onMouseEnter={() => { if (!running) setSubmenu('delete'); }}
            onMouseLeave={() => setSubmenu((curr) => (curr === 'delete' ? null : curr))}
          >
            <button
              type="button"
              role="menuitem"
              className="web-action-item danger has-sub"
              disabled={running}
              title={running ? '请先停止设备后再删除' : undefined}
              onClick={(e) => {
                e.stopPropagation();
                setSubmenu((curr) => (curr === 'delete' ? null : 'delete'));
              }}
            >
              <span className="web-action-ico">🗑</span>
              <span>删除窗口</span>
              <span className="web-sub-arrow">›</span>
            </button>
            {submenu === 'delete' && !running && (
              <div className={`web-action-submenu${pos.openLeft ? ' open-left' : ' open-right'}`} role="menu">
                <button type="button" role="menuitem" className="web-action-item" onClick={(e) => run(e, () => onDelete(profile))}>
                  <span>移入回收站（可恢复）</span>
                </button>
                <button type="button" role="menuitem" className="web-action-item danger" onClick={(e) => run(e, () => onDeletePermanent(profile))}>
                  <span>彻底删除（不可恢复）</span>
                </button>
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
