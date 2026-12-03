import { useMemo, useState } from 'react';
import type {
  AssignableRole,
  OrganizationInviteInput,
  OrganizationMemberUpdateInput,
  OrganizationMemberView,
  OrganizationProfileScope,
  ProfileGroup,
  Role,
} from '@shadowedge/core';
import { ROLE_DESCRIPTIONS, ROLE_LABELS, canAssignRole, scopeSummary } from '../pages/team-presentation.js';
import { TeamDialog } from './TeamDialog.js';

const ASSIGNABLE_ROLES: AssignableRole[] = ['admin', 'leader', 'operator', 'auditor'];

interface Props {
  actorRole: Role;
  groups: ProfileGroup[];
  member?: OrganizationMemberView;
  offline?: boolean;
  onClose: () => void;
  onInvite: (input: OrganizationInviteInput) => Promise<void>;
  onUpdate: (input: OrganizationMemberUpdateInput) => Promise<void>;
  onDanger: (action: 'suspend' | 'activate' | 'remove', member: OrganizationMemberView) => void;
}

function initialRole(role: Role): AssignableRole {
  return role === 'owner' ? 'operator' : role;
}

function initialScope(member?: OrganizationMemberView): OrganizationProfileScope {
  return member?.membership.profileScope ?? { mode: 'none' };
}

export function TeamMemberDialog({ actorRole, groups, member, offline = false, onClose, onInvite, onUpdate, onDanger }: Props) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState(member?.displayName ?? '');
  const [role, setRole] = useState<AssignableRole>(initialRole(member?.membership.role ?? 'operator'));
  const [scope, setScope] = useState<OrganizationProfileScope>(initialScope(member));
  const [groupSearch, setGroupSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const editing = member !== undefined;
  const formId = editing ? 'edit-team-member-form' : 'invite-team-member-form';

  const filteredGroups = useMemo(() => {
    const keyword = groupSearch.trim().toLocaleLowerCase();
    return groups.filter((group) => !keyword || group.name.toLocaleLowerCase().includes(keyword));
  }, [groups, groupSearch]);

  const setGroupIDs = (groupIds: string[]) => {
    if (scope.mode !== 'groups') return;
    setScope({ ...scope, groupIds });
  };

  const toggleGroup = (groupId: string, checked: boolean) => {
    if (scope.mode !== 'groups') return;
    const next = checked ? [...new Set([...scope.groupIds, groupId])] : scope.groupIds.filter((id) => id !== groupId);
    setGroupIDs(next);
  };

  const submit = async () => {
    setError(undefined);
    if (offline) {
      setError('当前离线，恢复网络后才能保存。');
      return;
    }
    const normalizedEmail = email.trim().toLocaleLowerCase();
    if (!editing && (!normalizedEmail.includes('@') || normalizedEmail.length > 320)) {
      setError('请输入有效的邮箱地址。');
      return;
    }
    if (scope.mode === 'groups' && scope.groupIds.length === 0 && !scope.includeUngrouped) {
      setError('请至少选择一个环境分组，或改为“暂不授权”。');
      return;
    }
    setSaving(true);
    try {
      if (member) {
        const input: OrganizationMemberUpdateInput = {
          membershipId: member.membership.id,
          role,
          profileScope: scope,
          expectedUpdatedAt: member.membership.updatedAt,
        };
        await onUpdate(input);
      } else {
        const input: OrganizationInviteInput = {
          email: normalizedEmail,
          displayName: displayName.trim() || undefined,
          role,
          profileScope: scope,
        };
        await onInvite(input);
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <TeamDialog
      title={editing ? '管理成员' : '邀请成员'}
      description={editing ? member.email : '对方使用该邮箱登录后，可在团队页面接受邀请。'}
      busy={saving}
      className="team-member-dialog"
      onClose={onClose}
      footer={
        <div className="team-dialog-footer-layout">
          <div className="team-danger-actions">
            {member && <>
              <button type="button" className="button small" disabled={saving || offline}
                onClick={() => onDanger(member.membership.status === 'suspended' ? 'activate' : 'suspend', member)}>
                {member.membership.status === 'suspended' ? '恢复成员' : '停用成员'}
              </button>
              <button type="button" className="button small danger-quiet" disabled={saving || offline}
                onClick={() => onDanger('remove', member)}>移除成员</button>
            </>}
          </div>
          <div className="team-dialog-footer-actions">
            <button type="button" className="button small" disabled={saving} onClick={onClose}>取消</button>
            <button type="submit" form={formId} className="button primary small" disabled={saving || offline}>
              {saving ? '保存中…' : offline ? '等待联网' : editing ? '保存更改' : '创建邀请'}
            </button>
          </div>
        </div>
      }
    >
      <form id={formId} className="team-member-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {error && <p role="alert" className="form-message danger team-form-error">{error}</p>}
        {offline && <p role="status" className="form-message warning team-form-error">当前离线。可以查看已填写内容，但不能发送邀请或保存权限。</p>}
        {!editing && <label className="field">邮箱 *
          <input className="input" type="email" autoComplete="email" value={email} data-dialog-initial
            placeholder="operator@example.com" onChange={(event) => setEmail(event.target.value)} />
        </label>}
        {editing ? <div className="team-field-static"><span>登录账号</span><strong>{member.displayName || '未设置姓名'} · {member.email}</strong></div> : <>
          <label className="field">邀请备注（可选）
            <input className="input" value={displayName} maxLength={120}
              placeholder="例如：王五 / 负责 Amazon 美国店" onChange={(event) => setDisplayName(event.target.value)} />
          </label>
          <p className="team-field-note">备注只保存在邀请记录中，不会修改对方的账号姓名。</p>
        </>}

        <label className="field">预设角色
          <select className="select" value={role} onChange={(event) => {
            const next = ASSIGNABLE_ROLES.find((candidate) => candidate === event.target.value);
            if (next) setRole(next);
          }}>
            {ASSIGNABLE_ROLES.filter((candidate) => canAssignRole(actorRole, candidate)).map((candidate) =>
              <option key={candidate} value={candidate}>{ROLE_LABELS[candidate]}</option>)}
          </select>
        </label>
        <p className="team-role-description">{ROLE_DESCRIPTIONS[role]}</p>

        <fieldset className="team-scope-fieldset">
          <legend>环境访问范围</legend>
          <div className="team-scope-options">
            {(['all', 'groups', 'none'] as const).map((mode) => <label key={mode} className={`team-scope-option${scope.mode === mode ? ' selected' : ''}`}>
              <input type="radio" name="profile-scope" value={mode} checked={scope.mode === mode}
                onChange={() => {
                  if (mode === 'all') setScope({ mode: 'all' });
                  if (mode === 'none') setScope({ mode: 'none' });
                  if (mode === 'groups') setScope({ mode: 'groups', groupIds: scope.mode === 'groups' ? scope.groupIds : [], includeUngrouped: false });
                }} />
              <span><strong>{mode === 'all' ? '全部环境' : mode === 'groups' ? '指定分组' : '暂不授权'}</strong>
                <small>{mode === 'all' ? '包含以后新增的分组和未分组环境' : mode === 'groups' ? '按当前分组动态继承，环境换组后自动变化' : '成员登录后看不到任何团队环境'}</small>
              </span>
            </label>)}
          </div>
        </fieldset>

        {scope.mode === 'groups' && <div className="team-group-picker">
          <input className="input" aria-label="搜索环境分组" value={groupSearch} placeholder="搜索分组…" onChange={(event) => setGroupSearch(event.target.value)} />
          <div className="team-group-list">
            {filteredGroups.length === 0 && <p className="team-group-empty">没有匹配的分组。可先在“环境管理”中创建分组。</p>}
            {filteredGroups.map((group) => <label key={group.id} className="team-group-checkbox">
              <input type="checkbox" checked={scope.groupIds.includes(group.id)} onChange={(event) => toggleGroup(group.id, event.target.checked)} />
              <span>{group.name}</span>
            </label>)}
          </div>
          <label className="check-setting team-ungrouped-check">
            <input type="checkbox" checked={scope.includeUngrouped} onChange={(event) => setScope({ ...scope, includeUngrouped: event.target.checked })} />
            <span><strong>同时包含未分组环境</strong><small>“指定分组”不会自动包含未分组环境。</small></span>
          </label>
          <p className="team-scope-summary">当前范围：{scopeSummary(scope, groups)}</p>
        </div>}

        <div className="team-transition-notice" role="note">
          <strong>团队环境共享尚未启用</strong>
          <span>角色和分组范围现在会保存，但尚不能过滤其他成员的本地环境；组织配置共享完成后才会正式生效。</span>
        </div>
      </form>
    </TeamDialog>
  );
}
