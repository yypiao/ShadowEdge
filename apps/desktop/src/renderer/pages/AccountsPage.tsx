import { useEffect, useState } from 'react';
import type { AccountCredential } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { toastError, useStore } from '../store.js';

const INITIAL_FORM = {
  label: '', origin: 'https://', username: '', password: '',
  usernameSelector: '#email', passwordSelector: '#password', submitSelector: '',
};

export function AccountsPage() {
  const { profiles, toast } = useStore();
  const [profileId, setProfileId] = useState('');
  const [accounts, setAccounts] = useState<AccountCredential[]>([]);
  const [form, setForm] = useState(INITIAL_FORM);
  const [saving, setSaving] = useState(false);
  const selectedProfile = profiles.find((profile) => profile.id === profileId);

  const refresh = async (id: string) => {
    if (!id) { setAccounts([]); return; }
    try { setAccounts(await window.shadowedge.api['account:list'](id)); }
    catch (error) { toastError(error); }
  };

  useEffect(() => { if (!profileId && profiles[0]) setProfileId(profiles[0].id); }, [profiles, profileId]);
  useEffect(() => { void refresh(profileId); }, [profileId]);

  const update = (key: keyof typeof INITIAL_FORM, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const save = async () => {
    if (!profileId) return;
    setSaving(true);
    try {
      await window.shadowedge.api['account:upsert']({
        profileId, label: form.label.trim(), origin: form.origin.trim(), username: form.username,
        usernameSelector: form.usernameSelector.trim(), passwordSelector: form.passwordSelector.trim(),
        submitSelector: form.submitSelector.trim() || undefined, password: form.password,
      });
      setForm(INITIAL_FORM);
      await refresh(profileId);
      toast('info', '账号凭据已加密保存');
    } catch (error) { toastError(error); }
    finally { setSaving(false); }
  };

  const autofill = async (id: string, submit: boolean) => {
    try {
      await window.shadowedge.api['account:autofill']({ id, submit });
      toast('info', submit ? '已填充并点击提交' : '已在匹配页面完成填充');
    } catch (error) { toastError(error); }
  };

  const remove = async (id: string) => {
    try {
      await window.shadowedge.api['account:delete'](id);
      await refresh(profileId);
      toast('info', '凭据已删除');
    } catch (error) { toastError(error); }
  };

  return (
    <div className="content-container">
      <PageHeader eyebrow="ACCOUNT VAULT" title="账号凭据"
        description="按环境隔离管理登录凭据，密码加密保存，界面不提供明文查看。" />

      <section className="surface-card context-bar">
        <div className="context-icon"><Icon name="layers" size={18} /></div>
        <label className="field context-field">当前所属环境
          <select className="select" value={profileId} onChange={(event) => setProfileId(event.target.value)}>
            {profiles.length === 0 && <option value="">请先创建环境</option>}
            {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
        </label>
        <div className="context-summary"><strong>{accounts.length}</strong><span>个已保存凭据</span></div>
        <span className={`status-pill ${selectedProfile?.status === 'running' ? 'success' : ''}`}>
          <span className="status-dot" />{selectedProfile?.status === 'running' ? '环境运行中' : '环境未运行'}
        </span>
      </section>

      <div className="security-banner"><Icon name="shield" size={16} /><span>填充前会严格校验网站 Origin 与密码框类型，凭据仅用于当前匹配页面。</span></div>

      {profileId ? (
        <div className="accounts-layout">
          <form className="surface-card form-card" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <div className="section-heading"><div><h3 className="section-title">新增凭据</h3><p className="section-description">保存后将无法查看密码，请确认信息准确。</p></div><Icon name="plus" size={18} /></div>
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
                  <input className="input" required={key !== 'submitSelector'} type={type} value={form[key]}
                    autoComplete={key === 'password' ? 'new-password' : 'off'} placeholder={placeholder}
                    onChange={(event) => update(key, event.target.value)} />
                </label>
              ))}
            </div>
            <div className="form-footer"><span className="form-hint"><Icon name="shield" size={13} />信封加密存储</span><button type="submit" className="button primary" disabled={saving}>{saving ? '加密保存中…' : '加密保存'}</button></div>
          </form>

          <section className="surface-card saved-card">
            <div className="section-heading"><div><h3 className="section-title">已保存凭据</h3><p className="section-description">仅显示当前环境中的账号</p></div><span className="count-badge">{accounts.length}</span></div>
            {selectedProfile?.status !== 'running' && accounts.length > 0 && <div className="inline-notice warning"><Icon name="alert" size={14} />启动环境并打开对应登录页后才能填充。</div>}
            {accounts.length === 0 ? (
              <div className="empty-state compact"><div className="empty-icon"><Icon name="key" size={22} /></div><h3>还没有账号凭据</h3><p>在左侧添加第一个登录账号。</p></div>
            ) : (
              <div className="credential-list">{accounts.map((account) => (
                <article key={account.id} className="credential-card">
                  <div className="credential-icon"><Icon name="key" size={17} /></div>
                  <div className="credential-info"><strong>{account.label}</strong><span>{account.username}</span><small title={account.origin}>{account.origin}</small></div>
                  <div className="credential-actions">
                    <button type="button" className="button small" disabled={selectedProfile?.status !== 'running'} onClick={() => void autofill(account.id, false)}>填充</button>
                    <button type="button" className="button small primary" disabled={selectedProfile?.status !== 'running' || !account.submitSelector} onClick={() => void autofill(account.id, true)}>填充并登录</button>
                    <button type="button" className="icon-button danger" aria-label={`删除凭据 ${account.label}`} title="删除凭据" onClick={() => void remove(account.id)}><Icon name="trash" size={14} /></button>
                  </div>
                </article>
              ))}</div>
            )}
          </section>
        </div>
      ) : (
        <div className="surface-card empty-state"><div className="empty-icon"><Icon name="layers" size={24} /></div><h3>请先创建浏览器环境</h3><p>账号凭据需要归属到一个独立环境。</p></div>
      )}
    </div>
  );
}
