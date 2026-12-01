import { useEffect, useRef, useState } from 'react';
import type { AccountCredential } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { toastError, useStore } from '../store.js';

const INITIAL_FORM = {
  label: '', origin: 'https://', username: '', password: '',
  usernameSelector: '#email', passwordSelector: '#password', submitSelector: '',
  totpSecret: '', totpSelector: '#otp', totpDigits: '6',
};

export function AccountsPage() {
  const { profiles, toast } = useStore();
  const [profileId, setProfileId] = useState('');
  const [accounts, setAccounts] = useState<AccountCredential[]>([]);
  const [trashAccounts, setTrashAccounts] = useState<AccountCredential[]>([]);
  const [view, setView] = useState<'active' | 'trash'>('active');
  const [form, setForm] = useState(INITIAL_FORM);
  const [saving, setSaving] = useState(false);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [editing, setEditing] = useState<AccountCredential>();
  const formRef = useRef<HTMLFormElement>(null);
  const selectedProfile = profiles.find((profile) => profile.id === profileId);

  const refresh = async (id: string) => {
    if (!id) { setAccounts([]); setTrashAccounts([]); return; }
    try {
      const [active, deleted] = await Promise.all([
        window.shadowedge.api['account:list'](id),
        window.shadowedge.api['account:listDeleted'](id),
      ]);
      setAccounts(active);
      setTrashAccounts(deleted);
    }
    catch (error) { toastError(error); }
  };

  useEffect(() => { if (!profileId && profiles[0]) setProfileId(profiles[0].id); }, [profiles, profileId]);
  useEffect(() => { void refresh(profileId); }, [profileId]);

  const update = (key: keyof typeof INITIAL_FORM, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const resetForm = () => {
    setEditing(undefined);
    setForm(INITIAL_FORM);
    setTotpEnabled(false);
  };

  const beginEdit = (account: AccountCredential) => {
    setEditing(account);
    setForm({
      label: account.label, origin: account.origin, username: account.username, password: '',
      usernameSelector: account.usernameSelector, passwordSelector: account.passwordSelector,
      submitSelector: account.submitSelector ?? '', totpSecret: '',
      totpSelector: account.totp?.selector ?? '#otp', totpDigits: String(account.totp?.digits ?? 6),
    });
    setTotpEnabled(Boolean(account.totp));
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const save = async () => {
    if (!profileId) return;
    const wasEditing = Boolean(editing);
    setSaving(true);
    try {
      await window.shadowedge.api['account:upsert']({
        ...(editing ? { id: editing.id } : {}),
        profileId, label: form.label.trim(), origin: form.origin.trim(), username: form.username,
        usernameSelector: form.usernameSelector.trim(), passwordSelector: form.passwordSelector.trim(),
        submitSelector: form.submitSelector.trim() || undefined, password: form.password,
        ...(totpEnabled ? {
          totp: {
            selector: form.totpSelector.trim(),
            digits: form.totpDigits === '8' ? 8 as const : 6 as const,
            period: 30 as const,
          },
          ...(form.totpSecret ? { totpSecret: form.totpSecret } : {}),
        } : editing?.totp ? { disableTotp: true } : {}),
      });
      resetForm();
      await refresh(profileId);
      toast('info', wasEditing ? '账号凭据已更新' : '账号凭据已加密保存');
    } catch (error) { toastError(error); }
    finally { setSaving(false); }
  };

  const autofill = async (id: string, submit: boolean) => {
    try {
      const result = await window.shadowedge.api['account:autofill']({ id, submit });
      const fields = result.secondFactorFilled ? '账号、密码和二步验证码' : '账号和密码';
      toast('info', submit ? `已填充${fields}，并点击提交` : `已在匹配页面填充${fields}`);
    } catch (error) { toastError(error); }
  };

  const remove = async (account: AccountCredential) => {
    if (!window.confirm(`将凭据「${account.label}」移入回收站吗？密码和二步验证配置会保留，恢复后可继续使用。`)) return;
    try {
      await window.shadowedge.api['account:delete'](account.id);
      if (editing?.id === account.id) resetForm();
      await refresh(profileId);
      toast('info', '凭据已移入回收站');
    } catch (error) { toastError(error); }
  };

  const restore = async (account: AccountCredential) => {
    try {
      await window.shadowedge.api['account:restore'](account.id);
      await refresh(profileId);
      toast('info', `凭据「${account.label}」已恢复`);
    } catch (error) { toastError(error); }
  };

  const deletePermanently = async (account: AccountCredential) => {
    if (!window.confirm(`永久删除凭据「${account.label}」吗？密码和二步验证密钥将被清除，此操作无法撤销。`)) return;
    try {
      await window.shadowedge.api['account:deletePermanently'](account.id);
      await refresh(profileId);
      toast('info', '凭据已永久删除');
    } catch (error) { toastError(error); }
  };

  return (
    <div className="content-container">
      <PageHeader eyebrow="ACCOUNT VAULT" title="账号凭据"
        description="按环境隔离管理登录凭据，密码与二步验证密钥加密保存，界面不提供明文查看。" />

      <section className="surface-card context-bar">
        <div className="context-icon"><Icon name="layers" size={18} /></div>
        <label className="field context-field">当前所属环境
          <select className="select" value={profileId} disabled={saving} onChange={(event) => { resetForm(); setView('active'); setProfileId(event.target.value); }}>
            {profiles.length === 0 && <option value="">请先创建环境</option>}
            {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
        </label>
        <div className="context-summary"><strong>{accounts.length}</strong><span>个已保存凭据</span></div>
        <span className={`status-pill ${selectedProfile?.status === 'running' ? 'success' : ''}`}>
          <span className="status-dot" />{selectedProfile?.status === 'running' ? '环境运行中' : '环境未运行'}
        </span>
      </section>

      <div className="security-banner"><Icon name="shield" size={16} /><span>填充前会严格校验网站 Origin、密码框与验证码输入框，凭据仅用于当前匹配页面。</span></div>

      {profileId && <div className="profile-view-tabs account-view-tabs" aria-label="凭据视图">
        <button type="button" className={view === 'active' ? 'active' : ''} onClick={() => setView('active')}>凭据列表 ({accounts.length})</button>
        <button type="button" className={view === 'trash' ? 'active' : ''} onClick={() => setView('trash')}>回收站 ({trashAccounts.length})</button>
      </div>}

      {profileId ? view === 'active' ? (
        <div className="accounts-layout">
          <form ref={formRef} className={`surface-card form-card${editing ? ' editing' : ''}`} onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <div className="section-heading"><div><h3 className="section-title">{editing ? '编辑凭据' : '新增凭据'}</h3><p className="section-description">{editing ? '密码和二步密钥留空则保持不变。' : '保存后将无法查看密码，请确认信息准确。'}</p></div><Icon name={editing ? 'pencil' : 'plus'} size={18} /></div>
            <div className="form-grid">
              {([
                ['label', '凭据名称', 'Amazon 主账号', 'text'],
                ['origin', '网站 Origin', 'https://example.com', 'url'],
                ['username', '用户名', 'alice@example.com', 'text'],
                ['password', '密码', '保存后不可查看', 'password'],
                ['usernameSelector', '用户名选择器', '#email', 'text'],
                ['passwordSelector', '密码选择器', '#password', 'text'],
                ['submitSelector', '提交按钮选择器（可选）', '#login', 'text'],
              ] as const).map(([key, label, placeholder, type]) => (
                <label key={key} className={`field${key === 'submitSelector' ? ' field-full' : ''}`}>{label}
                  <input className="input" required={key !== 'submitSelector' && !(editing && key === 'password')} type={type} value={form[key]}
                    autoComplete={key === 'password' ? 'new-password' : 'off'}
                    placeholder={editing && key === 'password' ? '留空则保持原密码' : placeholder}
                    onChange={(event) => update(key, event.target.value)} />
                </label>
              ))}
            </div>
            <label className="totp-toggle">
              <input aria-label="同时配置 TOTP 二步验证" type="checkbox" checked={totpEnabled} onChange={(event) => setTotpEnabled(event.target.checked)} />
              <span><strong>{editing ? '启用 TOTP 二步验证' : '同时配置 TOTP 二步验证'}</strong><small>{editing?.totp ? '取消勾选并保存将停用二步验证；密钥不会明文显示' : '自动填充登录密码后，再填充当前 30 秒验证码'}</small></span>
            </label>
            {totpEnabled && (
              <div className="totp-settings">
                <div className="form-grid">
                  <label className="field field-full">TOTP 密钥或 otpauth:// 链接
                    <input className="input" required={!editing?.totp} type="password" value={form.totpSecret} autoComplete="off"
                      placeholder={editing?.totp ? '留空保持原密钥；输入新密钥则替换' : 'Base32 密钥，保存后不可查看'}
                      onChange={(event) => update('totpSecret', event.target.value)} />
                  </label>
                  <label className="field">验证码输入框选择器
                    <input className="input" required value={form.totpSelector} placeholder="#otp"
                      onChange={(event) => update('totpSelector', event.target.value)} />
                  </label>
                  <label className="field">验证码位数
                    <select aria-label="验证码位数" className="select" value={form.totpDigits} onChange={(event) => update('totpDigits', event.target.value)}>
                      <option value="6">6 位（常见）</option><option value="8">8 位</option>
                    </select>
                  </label>
                </div>
                <p className="totp-hint"><Icon name="shield" size={13} />密钥独立加密保存；页面不显示密钥或实时验证码，只自动填充到匹配网站。</p>
              </div>
            )}
            <div className="form-footer"><span className="form-hint"><Icon name="shield" size={13} />信封加密存储</span><div className="form-actions">{editing && <button type="button" className="button small" disabled={saving} onClick={resetForm}>取消编辑</button>}<button type="submit" className="button primary" disabled={saving}>{saving ? '保存中…' : editing ? '保存修改' : '加密保存'}</button></div></div>
          </form>

          <section className="surface-card saved-card">
            <div className="section-heading"><div><h3 className="section-title">已保存凭据</h3><p className="section-description">仅显示当前环境中的账号</p></div><span className="count-badge">{accounts.length}</span></div>
            {selectedProfile?.status !== 'running' && accounts.length > 0 && <div className="inline-notice warning"><Icon name="alert" size={14} />启动环境并打开对应登录页后才能填充。</div>}
            {accounts.length === 0 ? (
              <div className="empty-state compact"><div className="empty-icon"><Icon name="key" size={22} /></div><h3>还没有账号凭据</h3><p>在左侧添加第一个登录账号。</p></div>
            ) : (
              <div className="credential-list">{accounts.map((account) => (
                <article key={account.id} className={`credential-card${editing?.id === account.id ? ' editing' : ''}`}>
                  <div className="credential-icon"><Icon name="key" size={17} /></div>
                  <div className="credential-info"><strong>{account.label}</strong><span>{account.username}</span><small title={account.origin}>{account.origin}</small>
                    <span className={`credential-totp${account.totp ? ' configured' : ''}`}><Icon name="shield" size={11} />
                      {account.totp ? `已配置二步验证 · ${account.totp.digits} 位` : '未配置二步验证'}
                    </span>
                  </div>
                  <div className="credential-actions">
                    <button type="button" className="button small" disabled={selectedProfile?.status !== 'running'} onClick={() => void autofill(account.id, false)}>填充</button>
                    <button type="button" className="button small primary" disabled={selectedProfile?.status !== 'running' || !account.submitSelector} onClick={() => void autofill(account.id, true)}>填充并登录</button>
                    <button type="button" className="button small" disabled={saving} onClick={() => beginEdit(account)}>编辑</button>
                    <button type="button" className="icon-button danger" aria-label={`删除凭据 ${account.label}`} title="移入回收站" onClick={() => void remove(account)}><Icon name="trash" size={14} /></button>
                  </div>
                </article>
              ))}</div>
            )}
          </section>
        </div>
      ) : (
        <section className="surface-card saved-card account-trash-card">
          <div className="section-heading"><div><h3 className="section-title">账号回收站</h3><p className="section-description">恢复后可继续编辑和填充；永久删除无法撤销</p></div><span className="count-badge">{trashAccounts.length}</span></div>
          {trashAccounts.length === 0 ? (
            <div className="empty-state compact"><div className="empty-icon"><Icon name="trash" size={22} /></div><h3>回收站为空</h3><p>删除的账号凭据会先保留在这里。</p></div>
          ) : (
            <div className="credential-list">{trashAccounts.map((account) => (
              <article key={account.id} className="credential-card trash-credential">
                <div className="credential-icon"><Icon name="key" size={17} /></div>
                <div className="credential-info"><strong>{account.label}</strong><span>{account.username}</span><small title={account.origin}>{account.origin}</small>
                  <small>移入时间：{account.deletedAt ? new Date(account.deletedAt).toLocaleString('zh-CN') : '未知'}</small>
                </div>
                <div className="credential-actions">
                  <button type="button" className="button small primary" onClick={() => void restore(account)}>恢复凭据</button>
                  <button type="button" className="button small danger" onClick={() => void deletePermanently(account)}>永久删除</button>
                </div>
              </article>
            ))}</div>
          )}
        </section>
      ) : (
        <div className="surface-card empty-state"><div className="empty-icon"><Icon name="layers" size={24} /></div><h3>请先创建浏览器环境</h3><p>账号凭据需要归属到一个独立环境。</p></div>
      )}
    </div>
  );
}
