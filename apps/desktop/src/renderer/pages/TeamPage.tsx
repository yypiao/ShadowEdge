import { useCallback, useEffect, useState } from 'react';
import type {
  OrganizationCurrentContext,
  OrganizationDirectory,
  OrganizationInvitation,
  OrganizationInviteInput,
  OrganizationMemberUpdateInput,
  OrganizationMemberView,
  PendingOrganizationInvitation,
} from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { TeamConfirmDialog } from '../components/TeamConfirmDialog.js';
import { TeamDirectory } from '../components/TeamDirectory.js';
import { TeamMemberDialog } from '../components/TeamMemberDialog.js';
import { TeamRoleMatrix } from '../components/TeamRoleMatrix.js';
import { EnterpriseSecurityDialog } from '../components/EnterpriseSecurityDialog.js';
import { errorMessage, toastError, useStore } from '../store.js';
import { ROLE_LABELS, isManager, scopeSummary } from './team-presentation.js';

type View =
  | { status: 'loading' }
  | { status: 'login' }
  | { status: 'error'; message: string }
  | { status: 'suspended' }
  | { status: 'none'; pending: PendingOrganizationInvitation[] }
  | { status: 'ready'; context: OrganizationCurrentContext; directory: OrganizationDirectory | null };

type Editor = { kind: 'invite' } | { kind: 'member'; member: OrganizationMemberView };
type Confirm =
  | { kind: 'member'; action: 'suspend' | 'activate' | 'remove'; member: OrganizationMemberView }
  | { kind: 'revoke'; invitation: OrganizationInvitation };

export function TeamPage({ onOpenAccountSettings }: { onOpenAccountSettings: () => void }) {
  const groups = useStore((state) => state.groups);
  const toast = useStore((state) => state.toast);
  const [view, setView] = useState<View>({ status: 'loading' });
  const [tab, setTab] = useState<'members' | 'roles'>('members');
  const [editor, setEditor] = useState<Editor>();
  const [confirm, setConfirm] = useState<Confirm>();
  const [securityOpen, setSecurityOpen] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [teamName, setTeamName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState<string>();
  const [acceptingId, setAcceptingId] = useState<string>();

  const load = useCallback(async () => {
    setView({ status: 'loading' });
    try {
      const session = await window.shadowedge.api['auth:getSession'](undefined);
      if (!session) {
        setView({ status: 'login' });
        return;
      }
      const result = await window.shadowedge.api['organization:getContext'](undefined);
      if (result.status === 'suspended') {
        setView({ status: 'suspended' });
        return;
      }
      if (result.status === 'none') {
        const pending = await window.shadowedge.api['organization:listPendingInvitations'](undefined);
        setView({ status: 'none', pending });
        return;
      }
      const directory = isManager(result.context.membership.role)
        ? await window.shadowedge.api['organization:listMembers'](undefined)
        : null;
      setView({ status: 'ready', context: result.context, directory });
    } catch (error) {
      setView({ status: 'error', message: errorMessage(error) });
    }
  }, []);

  useEffect(() => {
    void load();
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const unsubscribe = window.shadowedge.on['auth:sessionChanged'](({ session }) => {
      if (!session) setView({ status: 'login' });
      else void load();
    });
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      unsubscribe();
    };
  }, [load]);

  const login = async () => {
    setLoggingIn(true);
    setLoginError(undefined);
    try {
      await window.shadowedge.api['auth:login']({ email: email.trim(), password });
      setPassword('');
      await load();
    } catch (error) {
      setLoginError(errorMessage(error));
    } finally {
      setLoggingIn(false);
    }
  };

  const createTeam = async () => {
    setCreating(true);
    setCreateError(undefined);
    try {
      await window.shadowedge.api['organization:create']({ name: teamName.trim() });
      toast('info', '团队已创建，现在可以邀请成员');
      await load();
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  const accept = async (invitation: PendingOrganizationInvitation) => {
    setAcceptingId(invitation.id);
    try {
      await window.shadowedge.api['organization:acceptInvitation'](invitation.id);
      toast('info', `已加入 ${invitation.organizationName}`);
      await load();
    } catch (error) {
      toastError(error);
    } finally {
      setAcceptingId(undefined);
    }
  };

  const patchMember = (updated: OrganizationMemberView) => {
    setView((current) => {
      if (current.status !== 'ready' || !current.directory) return current;
      return {
        ...current,
        directory: {
          ...current.directory,
          members: current.directory.members.map((member) =>
            member.membership.id === updated.membership.id ? updated : member),
        },
      };
    });
  };

  const invite = async (input: OrganizationInviteInput) => {
    const invitation = await window.shadowedge.api['organization:inviteMember'](input);
    setView((current) => current.status === 'ready' && current.directory ? {
      ...current,
      directory: { ...current.directory, invitations: [invitation, ...current.directory.invitations] },
    } : current);
    toast('info', '邀请已创建；对方登录后可在本页面接受');
  };

  const updateMember = async (input: OrganizationMemberUpdateInput) => {
    const updated = await window.shadowedge.api['organization:updateMember'](input);
    patchMember(updated);
    toast('info', '成员角色与环境范围已保存');
  };

  const runConfirm = async () => {
    if (!confirm) return;
    if (confirm.kind === 'revoke') {
      await window.shadowedge.api['organization:revokeInvitation'](confirm.invitation.id);
      setView((current) => current.status === 'ready' && current.directory ? {
        ...current,
        directory: {
          ...current.directory,
          invitations: current.directory.invitations.filter((invitation) => invitation.id !== confirm.invitation.id),
        },
      } : current);
      toast('info', '邀请已撤销');
      return;
    }
    const { member, action } = confirm;
    if (action === 'remove') {
      await window.shadowedge.api['organization:removeMember']({
        membershipId: member.membership.id, expectedUpdatedAt: member.membership.updatedAt,
      });
      setView((current) => {
        if (current.status !== 'ready' || !current.directory) return current;
        return {
          ...current,
          context: { ...current.context, memberCount: Math.max(1, current.context.memberCount - 1) },
          directory: { ...current.directory, members: current.directory.members.filter((item) => item.membership.id !== member.membership.id) },
        };
      });
      toast('info', '成员已移除；其个人账号和审计记录已保留');
      return;
    }
    const updated = await window.shadowedge.api['organization:setMemberStatus']({
      membershipId: member.membership.id,
      status: action === 'suspend' ? 'suspended' : 'active',
      expectedUpdatedAt: member.membership.updatedAt,
    });
    patchMember(updated);
    toast('info', action === 'suspend' ? '成员已停用' : '成员已恢复，原角色和分组范围仍然有效');
  };

  const title = view.status === 'ready' ? view.context.organization.name : '团队与权限';
  const description = view.status === 'ready'
    ? '管理成员、预设角色和环境分组授权。'
    : '邀请运营成员并分配职责，人员变动后及时收回访问。';
  const pendingCount = view.status === 'ready'
    ? view.directory?.invitations.filter((invitation) => invitation.status === 'pending').length ?? 0
    : view.status === 'none' ? view.pending.length : 0;

  return <div className="content-container team-container">
    <PageHeader eyebrow="TEAM & ACCESS" title={title} description={description}
      actions={view.status === 'ready' && view.directory && <>
        <button type="button" className="button" disabled={!online} onClick={() => setSecurityOpen(true)}>
          <Icon name="shield" size={14} />安全策略与公共资源
        </button>
        <button type="button" className="button primary" disabled={!online}
          onClick={() => setEditor({ kind: 'invite' })}><Icon name="plus" size={14} />邀请成员</button>
      </>} />
    <EnterpriseSecurityDialog open={securityOpen} onClose={() => setSecurityOpen(false)} />
    {!online && <div className="team-notice warning" role="status"><Icon name="alert" size={16} /><span>当前离线。可以查看已加载内容，但不能创建团队、邀请或修改权限。</span></div>}

    {view.status === 'loading' && <section role="status" className="team-state-card"><span className="loading-spinner" /><h3>正在读取团队信息</h3><p>正在验证登录状态和成员权限…</p></section>}
    {view.status === 'error' && <section role="alert" className="team-state-card error"><Icon name="alert" size={26} /><h3>暂时无法加载团队</h3><p>{view.message}</p><button type="button" className="button primary" onClick={() => void load()}>重新加载</button></section>}

    {view.status === 'login' && <section className="team-login-card surface-card">
      <div className="empty-icon"><Icon name="shield" size={24} /></div>
      <h3>登录后管理团队</h3><p>团队邀请和成员权限与 JueJie 账号绑定。请先登录；还没有账号时，可前往“设置”注册。</p>
      <form className="team-login-form" onSubmit={(event) => { event.preventDefault(); void login(); }}>
        <label className="field">邮箱<input className="input" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        <label className="field">密码<input className="input" type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {loginError && <p role="alert" className="form-message danger">{loginError}</p>}
        <button type="submit" className="button primary" disabled={loggingIn || !online}>{loggingIn ? '登录中…' : '登录'}</button>
      </form>
      <button type="button" className="button small team-text-button" onClick={onOpenAccountSettings}>前往账号设置注册或找回密码</button>
    </section>}

    {view.status === 'suspended' && <section role="alert" className="team-state-card"><div className="empty-icon"><Icon name="shield" size={24} /></div><h3>你的团队成员身份已停用</h3><p>你仍可使用个人工作区，但不能访问团队管理或团队资源。如需恢复，请联系团队所有者或管理员。</p><button type="button" className="button" onClick={onOpenAccountSettings}>返回个人账号设置</button></section>}

    {view.status === 'none' && <>
      {view.pending.length > 0 && <section className="team-pending-list">
        <h3>你有 {view.pending.length} 个待接受邀请</h3>
        {view.pending.map((invitation) => <article key={invitation.id} className="surface-card team-pending-card">
          <div><strong>{invitation.organizationName}</strong><p>{ROLE_LABELS[invitation.role]} · {scopeSummary(invitation.profileScope, groups)}</p><small>邀请有效期至 {new Date(invitation.expiresAt).toLocaleDateString('zh-CN')}</small></div>
          <button type="button" className="button primary" disabled={acceptingId === invitation.id || !online}
            onClick={() => void accept(invitation)}>{acceptingId === invitation.id ? '接受中…' : '接受邀请'}</button>
        </article>)}
      </section>}
      <section className="team-create-card surface-card">
        <div className="empty-icon"><Icon name="users" size={24} /></div>
        <h3>创建你的团队</h3><p>先建立团队，再邀请成员并分配角色。现有个人环境和配置不会自动转为团队资产。</p>
        {view.pending.length > 0 && <p className="team-create-pending-note">当前版本每人只能加入一个团队。若先创建自己的团队，将无法接受上述邀请。</p>}
        <form className="team-create-form" onSubmit={(event) => { event.preventDefault(); void createTeam(); }}>
          <label className="field">团队名称<input className="input" maxLength={80} required value={teamName} placeholder="例如：杭州运营一组" onChange={(event) => setTeamName(event.target.value)} /></label>
          {createError && <p role="alert" className="form-message danger">{createError}</p>}
          <button type="submit" className="button primary" disabled={creating || !teamName.trim() || !online}>{creating ? '创建中…' : '创建团队'}</button>
        </form>
      </section>
    </>}

    {view.status === 'ready' && <>
      <div className="team-stat-grid">
        <div className="team-stat"><span>团队成员</span><strong>{view.context.memberCount}</strong><small>不含已移除成员</small></div>
        <div className="team-stat"><span>待接受邀请</span><strong>{pendingCount}</strong><small>72 小时内有效</small></div>
        <div className="team-stat"><span>我的角色</span><strong className="team-stat-text">{ROLE_LABELS[view.context.membership.role]}</strong><small>{isManager(view.context.membership.role) ? '可管理成员与邀请' : '仅查看自己的权限'}</small></div>
        <div className="team-stat"><span>我的环境范围</span><strong className="team-stat-text">{scopeSummary(view.context.membership.profileScope, groups)}</strong><small>团队环境共享后生效</small></div>
      </div>
      <div className="team-notice info" role="note"><Icon name="alert" size={16} /><span>当前先开放成员与角色管理。分组范围已保存；组织配置共享完成前，不会改变本地个人环境的可见性。</span></div>
      {view.directory ? <>
        <div className="segmented team-tabs" role="tablist" aria-label="团队页面" onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 'members' : event.key === 'End' ? 'roles' : tab === 'members' ? 'roles' : 'members';
          setTab(next);
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-team-tab="${next}"]`)?.focus();
        }}>
          <button type="button" role="tab" data-team-tab="members" id="team-tab-members" aria-controls="team-tabpanel"
            aria-selected={tab === 'members'} tabIndex={tab === 'members' ? 0 : -1}
            className={tab === 'members' ? 'active' : ''} onClick={() => setTab('members')}>成员与邀请</button>
          <button type="button" role="tab" data-team-tab="roles" id="team-tab-roles" aria-controls="team-tabpanel"
            aria-selected={tab === 'roles'} tabIndex={tab === 'roles' ? 0 : -1}
            className={tab === 'roles' ? 'active' : ''} onClick={() => setTab('roles')}>角色说明</button>
        </div>
        <div id="team-tabpanel" role="tabpanel" aria-labelledby={tab === 'members' ? 'team-tab-members' : 'team-tab-roles'}>
          {tab === 'members' ? <TeamDirectory actorRole={view.context.membership.role} directory={view.directory} groups={groups} disabled={!online}
            onEdit={(member) => setEditor({ kind: 'member', member })}
            onStatus={(action, member) => setConfirm({ kind: 'member', action, member })}
            onRevoke={(invitation) => setConfirm({ kind: 'revoke', invitation })} /> : <TeamRoleMatrix />}
        </div>
      </> : <section className="surface-card team-my-access">
        <h3>我的权限</h3><p>你的角色为 <strong>{ROLE_LABELS[view.context.membership.role]}</strong>，环境范围为 <strong>{scopeSummary(view.context.membership.profileScope, groups)}</strong>。</p>
        <p>如需调整角色或访问范围，请联系团队所有者或管理员。</p>
        <TeamRoleMatrix />
      </section>}
    </>}

    {editor && view.status === 'ready' && <TeamMemberDialog actorRole={view.context.membership.role} groups={groups}
      offline={!online}
      member={editor.kind === 'member' ? editor.member : undefined}
      onClose={() => setEditor(undefined)} onInvite={invite} onUpdate={updateMember}
      onDanger={(action, member) => { setEditor(undefined); setConfirm({ kind: 'member', action, member }); }} />}
    {confirm && <TeamConfirmDialog
      offline={!online}
      title={confirm.kind === 'revoke' ? '撤销邀请？' : confirm.action === 'remove' ? '移除成员？' : confirm.action === 'suspend' ? '停用成员？' : '恢复成员？'}
      confirmLabel={confirm.kind === 'revoke' ? '撤销邀请' : confirm.action === 'remove' ? '确认移除' : confirm.action === 'suspend' ? '确认停用' : '确认恢复'}
      description={confirm.kind === 'revoke'
        ? <p>撤销后，{confirm.invitation.email} 将无法再接受此邀请。你可以之后重新邀请。</p>
        : confirm.action === 'remove'
          ? <><p>此操作会移除 <strong>{confirm.member.email}</strong> 的团队访问和分组授权。</p><p>其个人账号、创建的环境、代理、RPA 和历史审计记录不会被删除。</p></>
          : confirm.action === 'suspend'
            ? <><p>停用后，<strong>{confirm.member.email}</strong> 将无法访问团队。</p><p>个人账号和个人配置不受影响；已有本地浏览器窗口的远程收口将在团队环境租约阶段处理。</p></>
            : <p>恢复 <strong>{confirm.member.email}</strong> 后，将按其保留的角色和分组范围重新获得团队访问。请先确认其职责仍然适用。</p>}
      onClose={() => setConfirm(undefined)} onConfirm={runConfirm} />}
  </div>;
}
