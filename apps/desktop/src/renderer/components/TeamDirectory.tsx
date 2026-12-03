import { useMemo, useState } from 'react';
import type {
  OrganizationDirectory,
  OrganizationInvitation,
  OrganizationMemberView,
  ProfileGroup,
  Role,
} from '@shadowedge/core';
import { Icon } from './Icon.js';
import {
  MEMBER_STATUS_LABELS,
  ROLE_LABELS,
  canManageMember,
  formatMemberDate,
  membershipDisplayName,
  scopeSummary,
} from '../pages/team-presentation.js';

interface Props {
  actorRole: Role;
  directory: OrganizationDirectory;
  groups: ProfileGroup[];
  disabled?: boolean;
  onEdit: (member: OrganizationMemberView) => void;
  onStatus: (action: 'suspend' | 'activate', member: OrganizationMemberView) => void;
  onRevoke: (invitation: OrganizationInvitation) => void;
}

export function TeamDirectory({ actorRole, directory, groups, disabled = false, onEdit, onStatus, onRevoke }: Props) {
  const [keyword, setKeyword] = useState('');
  const [status, setStatus] = useState<'all' | 'active' | 'suspended'>('all');
  const filtered = useMemo(() => {
    const normalized = keyword.trim().toLocaleLowerCase();
    return directory.members.filter((member) => {
      const name = membershipDisplayName(member.membership, member.email, member.displayName);
      const matchesKeyword = !normalized || name.toLocaleLowerCase().includes(normalized) ||
        member.email.toLocaleLowerCase().includes(normalized);
      return matchesKeyword && (status === 'all' || member.membership.status === status);
    });
  }, [directory.members, keyword, status]);
  const pendingInvitations = directory.invitations.filter((invitation) => invitation.status === 'pending');

  return <>
    <div className="team-toolbar">
      <div className="search-field"><Icon name="search" size={15} />
        <input className="input" aria-label="搜索成员" value={keyword} placeholder="搜索姓名或邮箱…" onChange={(event) => setKeyword(event.target.value)} />
      </div>
      <select className="select team-status-filter" aria-label="按成员状态筛选" value={status}
        onChange={(event) => setStatus(event.target.value === 'suspended' ? 'suspended' : event.target.value === 'active' ? 'active' : 'all')}>
        <option value="all">全部状态</option>
        <option value="active">正常</option>
        <option value="suspended">已停用</option>
      </select>
      <span className="team-toolbar-count">{filtered.length} 位成员</span>
    </div>

    <div className="table-card team-table-card">
      <div className="table-scroll">
        <table className="data-table team-table">
          <thead><tr><th>成员</th><th>角色</th><th>环境范围</th><th>状态与加入时间</th><th>操作</th></tr></thead>
          <tbody>
            {filtered.map((member) => {
              const name = membershipDisplayName(member.membership, member.email, member.displayName);
              const manageable = canManageMember(actorRole, member.membership.role);
              return <tr key={member.membership.id}>
                <td><div className="team-member-cell">
                  <span className="team-avatar">{name.slice(0, 1).toUpperCase()}</span>
                  <div><strong>{name}</strong><small>{member.email}</small></div>
                </div></td>
                <td><span className={`team-role-badge role-${member.membership.role}`}>{ROLE_LABELS[member.membership.role]}</span></td>
                <td><span className="team-scope-text" title={scopeSummary(member.membership.profileScope, groups)}>
                  {scopeSummary(member.membership.profileScope, groups)}
                </span></td>
                <td><span className={`team-member-status status-${member.membership.status}`}>
                  <span className="status-dot" />{MEMBER_STATUS_LABELS[member.membership.status]}
                </span><small className="team-joined-date">{formatMemberDate(member.membership.joinedAt)} 加入</small></td>
                <td><div className="team-row-actions">
                  {manageable ? <>
                    <button type="button" className="button small" disabled={disabled}
                      title={disabled ? '联网后可管理成员' : undefined} onClick={() => onEdit(member)}>管理</button>
                    <button type="button" className="button small" disabled={disabled}
                      title={disabled ? '联网后可修改成员状态' : undefined}
                      onClick={() => onStatus(member.membership.status === 'suspended' ? 'activate' : 'suspend', member)}>
                      {member.membership.status === 'suspended' ? '恢复' : '停用'}
                    </button>
                  </> : <span className="team-no-actions">—</span>}
                </div></td>
              </tr>;
            })}
          </tbody>
        </table>
        {filtered.length === 0 && <div className="table-empty"><Icon name="search" size={22} /><p>没有符合条件的成员</p><span>可以清空搜索或切换状态筛选。</span></div>}
      </div>
    </div>

    {pendingInvitations.length > 0 && <section className="team-invitations">
      <div className="section-heading"><div><h3 className="section-title">待接受邀请</h3><p className="section-description">对方使用受邀邮箱登录后，可在团队页面接受。</p></div><span className="team-count-badge">{pendingInvitations.length}</span></div>
      <div className="table-card">
        <div className="table-scroll"><table className="data-table team-table">
          <thead><tr><th>受邀邮箱</th><th>角色</th><th>环境范围</th><th>到期时间</th><th>操作</th></tr></thead>
          <tbody>{pendingInvitations.map((invitation) => <tr key={invitation.id}>
            <td><div className="team-member-cell"><span className="team-avatar invited">{invitation.email.slice(0, 1).toUpperCase()}</span><div><strong>{invitation.displayName ?? invitation.email}</strong>{invitation.displayName && <small>{invitation.email}</small>}</div></div></td>
            <td><span className="team-role-badge">{ROLE_LABELS[invitation.role]}</span></td>
            <td><span className="team-scope-text">{scopeSummary(invitation.profileScope, groups)}</span></td>
            <td className="time-cell">{formatMemberDate(invitation.expiresAt)}</td>
            <td><button type="button" className="button small danger-quiet" disabled={disabled}
              title={disabled ? '联网后可撤销邀请' : undefined} onClick={() => onRevoke(invitation)}>撤销邀请</button></td>
          </tr>)}</tbody>
        </table></div>
      </div>
    </section>}
  </>;
}
