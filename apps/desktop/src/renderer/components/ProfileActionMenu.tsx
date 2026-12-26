import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BrowserProfile, ProfileClearCacheScope } from '@shadowedge/core';
import { Icon } from './Icon.js';

export interface ProfileActionMenuProps {
  profile: BrowserProfile;
  disabled?: boolean;
  launchPending?: boolean;
  onEdit: (profile: BrowserProfile) => void;
  onClone: (profile: BrowserProfile) => void;
  onExportProfile: (profile: BrowserProfile) => void;
  onExportCookies: (profile: BrowserProfile) => void;
  onShare: (profile: BrowserProfile) => void;
  onTransfer: (profile: BrowserProfile) => void;
  onClearCache: (profile: BrowserProfile, scope: ProfileClearCacheScope) => void;
  onClearCookies: (profile: BrowserProfile) => void;
  onDelete: (profile: BrowserProfile) => void;
  onDeletePermanent: (profile: BrowserProfile) => void;
  onViewFingerprint: (profile: BrowserProfile) => void;
  onShowVersions: (profile: BrowserProfile) => void;
  onShowDownloads: (profile: BrowserProfile) => void;
  onUpgrade?: (profile: BrowserProfile) => void;
  onOpenNotifications?: (profile: BrowserProfile) => void;
}

type SubmenuKey = 'cache' | 'delete' | null;

export function ProfileActionMenu({
  profile,
  disabled = false,
  launchPending = false,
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
  onViewFingerprint,
  onShowVersions,
  onShowDownloads,
  onUpgrade,
  onOpenNotifications,
}: ProfileActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [submenu, setSubmenu] = useState<SubmenuKey>(null);
  const [position, setPosition] = useState<{ top: number; left: number; openLeft: boolean }>({
    top: 0,
    left: 0,
    openLeft: true,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const running = profile.status === 'running' || profile.status === 'launching';
  const busy = disabled || launchPending;

  const closeMenu = () => {
    setOpen(false);
    setSubmenu(null);
  };

  const toggleMenu = () => {
    if (busy) return;
    if (open) {
      closeMenu();
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const menuWidth = 220;
    const estimatedHeight = 420;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    let left = rect.right - menuWidth;
    if (left < 12) left = Math.min(rect.left, viewportWidth - menuWidth - 12);
    if (left + menuWidth > viewportWidth - 12) left = viewportWidth - menuWidth - 12;
    let top = rect.bottom + 6;
    if (top + estimatedHeight > viewportHeight - 12) {
      top = Math.max(12, rect.top - estimatedHeight - 6);
    }
    const openLeft = left > 190;
    setPosition({ top, left, openLeft });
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

  const run = (action: () => void) => {
    closeMenu();
    action();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-button profile-more-trigger${open ? ' active' : ''}`}
        aria-label={`更多操作 ${profile.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="更多操作"
        disabled={busy}
        onClick={toggleMenu}
      >
        <Icon name="moreVertical" size={15} />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          className="profile-action-menu"
          role="menu"
          aria-label={`环境 ${profile.name} 更多操作`}
          style={{ top: position.top, left: position.left }}
        >
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onEdit(profile))}
          >
            <Icon name="pencil" size={14} />
            <span>修改窗口配置</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onClone(profile))}
          >
            <Icon name="copy" size={14} />
            <span>克隆窗口</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onExportProfile(profile))}
          >
            <Icon name="external" size={14} />
            <span>导出窗口</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onExportCookies(profile))}
          >
            <Icon name="cookie" size={14} />
            <span>导出Cookie</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onShare(profile))}
          >
            <Icon name="share" size={14} />
            <span>分享窗口与他人共用</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            disabled={running}
            title={running ? '请先停止环境后再转移' : undefined}
            onClick={() => run(() => onTransfer(profile))}
          >
            <Icon name="transfer" size={14} />
            <span>转移窗口给他人</span>
          </button>

          <div className="profile-action-menu-divider" role="separator" />

          <div
            className="profile-action-submenu-wrap"
            onMouseEnter={() => { if (!running) setSubmenu('cache'); }}
            onMouseLeave={() => setSubmenu((current) => (current === 'cache' ? null : current))}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={submenu === 'cache'}
              className="profile-action-menu-item has-submenu"
              disabled={running}
              title={running ? '请先停止环境后再清空缓存' : undefined}
              onClick={() => setSubmenu((current) => (current === 'cache' ? null : 'cache'))}
            >
              <Icon name="eraser" size={14} />
              <span>清空窗口缓存</span>
              <Icon name="chevron" size={13} className="submenu-arrow" />
            </button>
            {submenu === 'cache' && !running && (
              <div
                className={`profile-action-submenu${position.openLeft ? ' open-left' : ' open-right'}`}
                role="menu"
                aria-label="清空窗口缓存选项"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="profile-action-menu-item"
                  onClick={() => run(() => onClearCache(profile, 'all'))}
                >
                  <span>清空全部缓存（保留Cookie）</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="profile-action-menu-item"
                  onClick={() => run(() => onClearCache(profile, 'http'))}
                >
                  <span>仅清空 HTTP / GPU 缓存</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="profile-action-menu-item"
                  onClick={() => run(() => onClearCache(profile, 'site-data'))}
                >
                  <span>仅清空站点数据缓存</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onClearCookies(profile))}
          >
            <Icon name="cookie" size={14} />
            <span>清除窗口Cookie</span>
          </button>

          <div className="profile-action-menu-divider" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onViewFingerprint(profile))}
          >
            <Icon name="shield" size={14} />
            <span>查看 / 更换指纹</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onShowVersions(profile))}
          >
            <Icon name="scroll" size={14} />
            <span>登录态版本</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-action-menu-item"
            onClick={() => run(() => onShowDownloads(profile))}
          >
            <Icon name="history" size={14} />
            <span>下载记录</span>
          </button>
          {running && onOpenNotifications && (
            <button
              type="button"
              role="menuitem"
              className="profile-action-menu-item"
              onClick={() => run(() => onOpenNotifications(profile))}
            >
              <Icon name="bell" size={14} />
              <span>网站通知权限</span>
            </button>
          )}
          {!profile.kernelUpgradeSourceId && profile.status === 'idle' && onUpgrade && (
            <button
              type="button"
              role="menuitem"
              className="profile-action-menu-item"
              onClick={() => run(() => onUpgrade(profile))}
            >
              <Icon name="cpu" size={14} />
              <span>内核升级</span>
            </button>
          )}

          <div className="profile-action-menu-divider" role="separator" />

          <div
            className="profile-action-submenu-wrap"
            onMouseEnter={() => { if (!running) setSubmenu('delete'); }}
            onMouseLeave={() => setSubmenu((current) => (current === 'delete' ? null : current))}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={submenu === 'delete'}
              className="profile-action-menu-item danger has-submenu"
              disabled={running}
              title={running ? '请先停止环境后再删除' : undefined}
              onClick={() => setSubmenu((current) => (current === 'delete' ? null : 'delete'))}
            >
              <Icon name="trash" size={14} />
              <span>删除窗口</span>
              <Icon name="chevron" size={13} className="submenu-arrow" />
            </button>
            {submenu === 'delete' && !running && (
              <div
                className={`profile-action-submenu${position.openLeft ? ' open-left' : ' open-right'}`}
                role="menu"
                aria-label="删除窗口选项"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="profile-action-menu-item"
                  onClick={() => run(() => onDelete(profile))}
                >
                  <span>移入回收站（可恢复）</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="profile-action-menu-item danger"
                  onClick={() => run(() => onDeletePermanent(profile))}
                >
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
