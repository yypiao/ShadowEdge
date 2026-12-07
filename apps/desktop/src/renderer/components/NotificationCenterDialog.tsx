import { Icon } from './Icon.js';
import { useDialogFocus } from './useDialogFocus.js';
import {
  MAX_SESSION_NOTIFICATIONS,
  useStore,
  type AppNotification,
  type NotificationResource,
  type SidebarTab,
} from '../store.js';

interface Props {
  currentSidebar: SidebarTab;
  onClose: () => void;
  onOpenPage: (tab: SidebarTab, resource?: NotificationResource) => void;
}

const LEVEL_LABELS: Record<AppNotification['level'], string> = {
  info: '结果',
  warn: '提醒',
  error: '错误',
};

const PAGE_LABELS: Record<SidebarTab, string> = {
  profiles: '环境管理',
  proxies: '代理线路',
  accounts: '账号凭据',
  rpa: '自动化',
  team: '团队与权限',
  audit: '操作日志',
  settings: '设置',
};

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('zh-CN', { hour12: false });
}

export function NotificationCenterDialog({ currentSidebar, onClose, onOpenPage }: Props) {
  const notifications = useStore((state) => state.notifications);
  const markAllRead = useStore((state) => state.markAllNotificationsRead);
  const markRead = useStore((state) => state.markNotificationRead);
  const clearNotifications = useStore((state) => state.clearNotifications);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const unreadCount = notifications.filter((item) => !item.read).length;

  return (
    <div className="dialog-backdrop notification-backdrop" onClick={onClose}>
      <div id="notification-center" ref={dialogRef} className="dialog-panel notification-dialog" role="dialog" aria-modal="true"
        aria-label="通知中心" onClick={(event) => event.stopPropagation()}>
        <header className="notification-header">
          <div>
            <h3>通知中心</h3>
            <p>{unreadCount > 0 ? `${unreadCount} 条未读消息` : notifications.length > 0 ? '本次消息均已读' : '暂无新消息'}</p>
          </div>
          <button type="button" className="icon-button notification-close" aria-label="关闭通知中心"
            data-dialog-initial-focus onClick={onClose}><Icon name="plus" size={18} /></button>
        </header>

        <div className="notification-toolbar">
          <span>仅保留本次使用中的最近 {MAX_SESSION_NOTIFICATIONS} 条提示</span>
          <button type="button" className="selection-text-button" disabled={unreadCount === 0} onClick={markAllRead}>
            全部标为已读
          </button>
        </div>

        <div className="notification-list" role="list" aria-label="消息列表">
          {notifications.length === 0 ? (
            <div className="notification-empty">
              <span className="notification-empty-icon"><Icon name="bell" size={25} /></span>
              <h4>还没有消息</h4>
              <p>操作结果、警告和错误会在这里保留，避免 toast 消失后无法回看。</p>
            </div>
          ) : notifications.map((item) => {
            const locateProxy = item.resource?.type === 'proxy';
            const showAction = item.level !== 'info' && (locateProxy || item.source !== currentSidebar);
            return (
              <article key={item.id} role="listitem"
                className={`notification-item ${item.level}${item.read ? ' read' : ' unread'}`}>
                <span className="notification-level-icon">
                  <Icon name={item.level === 'info' ? 'check' : 'alert'} size={16} />
                </span>
                <div className="notification-copy">
                  <div className="notification-item-meta">
                    <strong>{LEVEL_LABELS[item.level]}</strong>
                    <time dateTime={item.createdAt}>{formatTime(item.createdAt)}</time>
                    {!item.read && (
                      <>
                        <span className="sr-only">未读</span>
                        <span className="notification-unread-dot" aria-hidden="true" />
                      </>
                    )}
                  </div>
                  <p>{item.message}</p>
                  {showAction && (
                    <button type="button" className="notification-source-action"
                      aria-label={locateProxy
                        ? `前往${PAGE_LABELS[item.source]}并定位对应线路`
                        : `前往${PAGE_LABELS[item.source]}处理这条消息`}
                      onClick={() => {
                        markRead(item.id);
                        onOpenPage(item.source, item.resource);
                      }}>
                      {locateProxy ? '定位对应线路' : `前往${PAGE_LABELS[item.source]}`}
                      <Icon name="chevron" size={11} />
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>

        <footer className="notification-footer">
          <button type="button" className="button small notification-clear" disabled={notifications.length === 0}
            title="仅清空本次会话消息，不影响操作日志" onClick={clearNotifications}>
            <Icon name="trash" size={13} />清空记录
          </button>
          <div className="notification-footer-actions">
            <button type="button" className="button small" onClick={() => onOpenPage('audit')}>
              <Icon name="scroll" size={13} />查看操作日志
            </button>
            <button type="button" className="button small primary" onClick={onClose}>完成</button>
          </div>
        </footer>
      </div>
    </div>
  );
}
