import type {
  BrowserProfile, PlatformPolicy, ProfileGroup, ProfileProxyStatus, ProxyCredential, ProxyHealth,
} from '@shadowedge/core';
import { LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { Icon } from './Icon.js';
import { ProfileInstanceIcon } from './ProfileAppearanceEditor.js';
import type { ProfileColumnPreferences } from '../pages/profile-table-preferences.js';

const STATUS_LABEL: Record<BrowserProfile['status'], string> = {
  idle: '空闲',
  launching: '启动中',
  running: '运行中',
  error: '异常',
};

interface ProfileTableProps {
  profiles: BrowserProfile[];
  groups: ProfileGroup[];
  proxies: ProxyCredential[];
  proxyHealth: Record<string, ProxyHealth>;
  proxyRoutes: Record<string, ProfileProxyStatus>;
  policies: PlatformPolicy[];
  columns: ProfileColumnPreferences;
  selectedIds: Set<string>;
  disabled: boolean;
  pendingLaunches: Set<string>;
  favoritePending: Set<string>;
  onToggleSelected: (profileId: string) => void;
  onToggleFavorite: (profile: BrowserProfile) => void;
  onLaunch: (profileId: string) => Promise<void>;
  onClose: (profileId: string) => Promise<void>;
  onEdit: (profile: BrowserProfile) => void;
  onViewFingerprint: (profile: BrowserProfile) => void;
  onUpgrade: (profile: BrowserProfile) => void;
  onShowVersions: (profile: BrowserProfile) => void;
  onShowDownloads: (profile: BrowserProfile) => void;
  onBackup: (profile: BrowserProfile) => void;
  onDelete: (profile: BrowserProfile) => void;
  onSwitchSite: (profileId: string, siteId: string) => Promise<void>;
}

function formatLastUsed(value?: string): string {
  if (!value) return '尚未启动';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

function routeSummary(
  health: ProxyHealth | undefined,
  route: ProfileProxyStatus | undefined,
): { label: string; state: 'healthy' | 'failed' | 'warning' | 'unknown' } {
  if (route?.active === 'unavailable') return { label: '主备不可用', state: 'failed' };
  if (route?.active === 'backup') return { label: '备用生效', state: 'warning' };
  if (route?.active === 'partial-backup') return { label: '部分走备用', state: 'warning' };
  if (health?.reachable === false) return { label: '主线路不可用', state: 'failed' };
  if (health?.reachable === true) return { label: '主线路可用', state: 'healthy' };
  return { label: '尚未检测', state: 'unknown' };
}

export function ProfileTable({
  profiles, groups, proxies, proxyHealth, proxyRoutes, policies, columns, selectedIds, disabled, pendingLaunches,
  favoritePending, onToggleSelected, onToggleFavorite, onLaunch, onClose, onEdit, onViewFingerprint, onUpgrade, onShowVersions, onShowDownloads, onBackup,
  onDelete, onSwitchSite,
}: ProfileTableProps) {
  const proxyLabel = (proxyId?: string) => {
    if (proxyId === LOCAL_BACKUP_PROXY_ID) return '本地代理';
    return proxies.find((proxy) => proxy.id === proxyId)?.label;
  };

  return (
    <div className="table-scroll profile-table-scroll">
      <table className="data-table profile-data-table" aria-label="环境列表"
        data-optional-columns={Object.values(columns).filter(Boolean).length}>
        <caption className="sr-only">当前排序下的浏览器环境</caption>
        <thead>
          <tr>
            <th className="col-check" scope="col"><span className="sr-only">选择</span></th>
            <th scope="col">环境</th>
            {columns.platform && <th scope="col" data-profile-column="platform">平台 / 分组</th>}
            {columns.route && <th scope="col" data-profile-column="route">线路</th>}
            {columns.status && <th scope="col" data-profile-column="status">状态</th>}
            {columns.lastUsed && <th scope="col" data-profile-column="lastUsed">最近使用</th>}
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {profiles.map((profile) => {
            const groupName = groups.find((group) => group.id === profile.groupId)?.name ?? '未分组';
            const userTags = profile.tags.filter((tag) => tag.toLocaleLowerCase() !== profile.platformTag?.toLocaleLowerCase());
            const policy = policies.find((item) => item.tag === profile.platformTag);
            const siteValue = profile.platformSiteId ?? policy?.sites.find((item) => profile.startupUrls.includes(item.url))?.id ?? '';
            const checking = pendingLaunches.has(profile.id) && profile.status !== 'launching';
            const launching = profile.status === 'launching' || checking;
            const running = profile.status === 'running' || profile.status === 'launching';
            const route = routeSummary(profile.proxyId ? proxyHealth[profile.proxyId] : undefined, proxyRoutes[profile.id]);
            return (
              <tr key={profile.id} data-profile-id={profile.id} className={selectedIds.has(profile.id) ? 'selected' : undefined}>
                <td className="col-check">
                  <input aria-label={`选择环境 ${profile.name}`} type="checkbox" checked={selectedIds.has(profile.id)}
                    onChange={() => onToggleSelected(profile.id)} />
                </td>
                <td>
                  <div className="profile-table-name-cell">
                    <button type="button" className="icon-button profile-favorite-button"
                      aria-label={`${profile.favorite ? '取消星标' : '星标环境'} ${profile.name}`}
                      aria-pressed={Boolean(profile.favorite)} title={profile.favorite ? '取消星标' : '星标常用环境'}
                      disabled={disabled || launching || favoritePending.has(profile.id)} onClick={() => onToggleFavorite(profile)}>
                      <Icon name="star" size={13} />
                    </button>
                    <button type="button" className="profile-table-identity" onClick={() => onEdit(profile)}
                      disabled={disabled || pendingLaunches.has(profile.id)} title={`编辑 ${profile.name}`}>
                      <ProfileInstanceIcon name={profile.name} appearance={profile.appearance} compact />
                      <span>
                        <strong title={profile.name}>{profile.name}</strong>
                        {userTags.length > 0 && <small title={userTags.join('、')}>{userTags.slice(0, 2).join(' · ')}{userTags.length > 2 ? ` +${userTags.length - 2}` : ''}</small>}
                      </span>
                    </button>
                  </div>
                </td>
                {columns.platform && <td data-profile-column="platform">
                  <span className="profile-table-platform">{profile.platformTag ?? '通用环境'}</span>
                  <small className="profile-table-secondary">{groupName}</small>
                  {profile.platformTag && policy && (
                    <select className="profile-table-site" aria-label={`切换站点 ${profile.name}`} value={siteValue}
                      disabled={disabled || launching} onChange={(event) => void onSwitchSite(profile.id, event.target.value)}>
                      <option value="">切换站点…</option>
                      {policy.sites.map((site) => <option key={site.id} value={site.id}>{site.label}</option>)}
                    </select>
                  )}
                </td>}
                {columns.route && <td data-profile-column="route">
                  {profile.proxyId ? (
                    <>
                      <span className="profile-table-proxy" title={proxyLabel(profile.proxyId) ?? '未知线路'}>
                        <Icon name="globe" size={12} />
                        <span className="profile-table-proxy-name">{proxyLabel(profile.proxyId) ?? '未知线路'}</span>
                      </span>
                      <span className="proxy-health-badge" data-state={route.state}>{route.label}</span>
                    </>
                  ) : (
                    <span className="profile-table-proxy"><Icon name="globe" size={12} />直连</span>
                  )}
                  {profile.backupProxyId && (
                    <small className="profile-table-secondary" title={proxyLabel(profile.backupProxyId)}>
                      备用：{proxyLabel(profile.backupProxyId) ?? '未知线路'}
                    </small>
                  )}
                </td>}
                {columns.status && <td data-profile-column="status">
                  <span className="status-badge" data-status={profile.status}>● {checking ? '检查链路中' : STATUS_LABEL[profile.status]}</span>
                </td>}
                {columns.lastUsed && <td className="profile-table-time" data-profile-column="lastUsed">{formatLastUsed(profile.lastUsedAt)}</td>}
                <td>
                  <div className="profile-table-actions">
                    {running ? (
                      <button type="button" className="button small launch" aria-label={`停止 ${profile.name}`} disabled={disabled} onClick={() => void onClose(profile.id)}>
                        <Icon name="square" size={10} />停止
                      </button>
                    ) : (
                      <button type="button" className="button small launch" disabled={disabled || pendingLaunches.has(profile.id)}
                        aria-label={`启动 ${profile.name}`}
                        onClick={() => void onLaunch(profile.id)}>
                        <Icon name="play" size={11} />{pendingLaunches.has(profile.id) ? '检查中' : '启动'}
                      </button>
                    )}
                    {!profile.kernelUpgradeSourceId && profile.status === 'idle' && (
                      <button type="button" className="button small" aria-label={`内核升级 ${profile.name}`} disabled={disabled} onClick={() => onUpgrade(profile)}>内核</button>
                    )}
                    <button type="button" className="icon-button" aria-label={`编辑环境 ${profile.name}`} title="编辑环境"
                      disabled={disabled || pendingLaunches.has(profile.id)} onClick={() => onEdit(profile)}>
                      <Icon name="pencil" size={13} />
                    </button>
                    <button type="button" className="icon-button" aria-label={`查看指纹 ${profile.name}`} title="查看 / 更换指纹"
                      disabled={disabled} onClick={() => onViewFingerprint(profile)}>
                      <Icon name="shield" size={13} />
                    </button>
                    <button type="button" className="icon-button" aria-label={`登录态版本 ${profile.name}`} title="登录态版本"
                      disabled={disabled} onClick={() => onShowVersions(profile)}>
                      <Icon name="scroll" size={13} />
                    </button>
                    <button type="button" className="icon-button" aria-label={`下载记录 ${profile.name}`} title="下载记录与文件定位"
                      disabled={disabled} onClick={() => onShowDownloads(profile)}>
                      <Icon name="history" size={13} />
                    </button>
                    {profile.status === 'running' && (
                      <button type="button" className="icon-button" aria-label={`加密备份 ${profile.name}`} title="加密备份"
                        disabled={disabled} onClick={() => onBackup(profile)}>
                        <Icon name="download" size={13} />
                      </button>
                    )}
                    {profile.status !== 'running' && profile.status !== 'launching' && (
                      <button type="button" className="icon-button danger" aria-label={`移入回收站 ${profile.name}`} title="移入回收站"
                        disabled={disabled || pendingLaunches.has(profile.id)} onClick={() => onDelete(profile)}>
                        <Icon name="trash" size={13} />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
