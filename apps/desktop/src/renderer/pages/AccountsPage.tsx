import { useEffect, useRef, useState } from 'react';
import type { AccountCredential, AccountKind } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { AccountEditorDialog, ACCOUNT_KIND_LABELS } from '../components/AccountEditorDialog.js';
import { PasskeyDialog } from '../components/PasskeyDialog.js';
import { errorMessage, toastError, useStore } from '../store.js';

export function AccountsPage() {
  const { profiles, toast } = useStore();
  const [accounts, setAccounts] = useState<AccountCredential[]>([]);
  const [trashAccounts, setTrashAccounts] = useState<AccountCredential[]>([]);
  const [loginStates, setLoginStates] = useState<Record<string, string | undefined>>({});
  const [view, setView] = useState<'active' | 'trash'>('active');
  const [profileFilter, setProfileFilter] = useState('all');
  const [kindFilter, setKindFilter] = useState<'all' | AccountKind>('all');
  const [keyword, setKeyword] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const hasLoaded = useRef(false);
  const [editor, setEditor] = useState<{ account?: AccountCredential }>();
  const [passkeyAccount, setPasskeyAccount] = useState<AccountCredential>();
  const refreshRequest = useRef(0);
  const profileIds = profiles.map((profile) => profile.id).join(',');

  const refresh = async () => {
    const request = ++refreshRequest.current;
    if (!hasLoaded.current) setLoading(true);
    try {
      const [workspace, stateEntries] = await Promise.all([
        window.shadowedge.api['account:listWorkspace'](undefined),
        Promise.all(profiles.map(async (profile) => {
          const state = await window.shadowedge.api['profileState:listVersions'](profile.id);
          return [profile.id, state.current?.updatedAt] as const;
        })),
      ]);
      if (request !== refreshRequest.current) return;
      setAccounts(workspace.accounts);
      setTrashAccounts(workspace.deleted);
      setLoginStates(Object.fromEntries(stateEntries));
      setLoadError(undefined);
      hasLoaded.current = true;
    } catch (error) {
      if (request !== refreshRequest.current) return;
      if (hasLoaded.current) toastError(error);
      else setLoadError(errorMessage(error));
    } finally {
      if (request === refreshRequest.current) setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, [profileIds]);

  const profileName = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? '已删除环境';
  const profileRunning = (id: string) => profiles.some((profile) => profile.id === id && profile.status === 'running');
  const source = view === 'active' ? accounts : trashAccounts;
  const query = keyword.trim().toLocaleLowerCase();
  const visibleAccounts = source.filter((account) => {
    if (profileFilter !== 'all' && account.profileId !== profileFilter) return false;
    if (kindFilter !== 'all' && account.kind !== kindFilter) return false;
    if (!query) return true;
    return [
      account.label, account.username, account.origin, profileName(account.profileId),
      ACCOUNT_KIND_LABELS[account.kind], ...account.tags,
    ].some((value) => value.toLocaleLowerCase().includes(query));
  });

  const autofill = async (id: string, submit: boolean) => {
    try {
      const result = await window.shadowedge.api['account:autofill']({ id, submit });
      const fields = result.secondFactorFilled ? '账号、密码和二步验证码' : '账号和密码';
      await refresh();
      toast('info', submit ? `已填充${fields}，并点击提交` : `已在匹配页面填充${fields}`);
    } catch (error) { toastError(error); }
  };

  const remove = async (account: AccountCredential) => {
    if (!window.confirm(`将凭据「${account.label}」移入回收站吗？密码和二步验证配置会保留，恢复后可继续使用。`)) return;
    try {
      await window.shadowedge.api['account:delete'](account.id);
      if (editor?.account?.id === account.id) setEditor(undefined);
      await refresh();
      toast('info', '凭据已移入回收站');
    } catch (error) { toastError(error); }
  };

  const restore = async (account: AccountCredential) => {
    try {
      await window.shadowedge.api['account:restore'](account.id);
      await refresh();
      toast('info', `凭据「${account.label}」已恢复`);
    } catch (error) { toastError(error); }
  };

  const deletePermanently = async (account: AccountCredential) => {
    if (!window.confirm(`永久删除凭据「${account.label}」吗？密码和二步验证密钥将被清除，此操作无法撤销。`)) return;
    try {
      await window.shadowedge.api['account:deletePermanently'](account.id);
      await refresh();
      toast('info', '凭据已永久删除');
    } catch (error) { toastError(error); }
  };

  const resetFilters = () => {
    setKeyword('');
    setProfileFilter('all');
    setKindFilter('all');
  };

  const loginStateProfileIds = new Set(
    accounts.filter((account) => loginStates[account.profileId]).map((account) => account.profileId),
  );
  const involvedProfileIds = new Set(accounts.map((account) => account.profileId));
  const overviewUnavailable = loading || Boolean(loadError);
  const overviewValue = (value: number) => overviewUnavailable ? '—' : value;

  return (
    <div className="content-container accounts-page">
      <PageHeader eyebrow="LOGIN CREDENTIALS" title="账号凭据"
        description="集中管理所有环境的网站账号、密码、二步验证和登录态备份；密码与密钥不提供明文查看。"
        actions={<button type="button" className="button primary" disabled={profiles.length === 0} onClick={() => setEditor({})}><Icon name="plus" size={14} />新增账号</button>} />

      <section className="account-overview-grid" aria-label="账号凭据概览" aria-busy={loading}>
        <div className="account-overview-card"><span className="account-overview-icon"><Icon name="key" size={17} /></span><div><strong>{overviewValue(accounts.length)}</strong><span>全部凭据</span></div></div>
        <div className="account-overview-card"><span className="account-overview-icon success"><Icon name="shield" size={17} /></span><div><strong>{overviewValue(accounts.filter((account) => account.totp).length)}</strong><span>已配置二步验证</span></div></div>
        <div className="account-overview-card"><span className="account-overview-icon state"><Icon name="check" size={17} /></span><div><strong>{overviewValue(loginStateProfileIds.size)}</strong><span>有登录态备份的环境</span></div></div>
        <div className="account-overview-card"><span className="account-overview-icon neutral"><Icon name="layers" size={17} /></span><div><strong>{overviewValue(involvedProfileIds.size)}</strong><span>涉及环境</span></div></div>
      </section>

      <div className="security-banner"><Icon name="shield" size={16} /><span>填充前严格校验网站 Origin 和输入框；“最近填充”只代表填充动作完成，不代表平台已登录成功；登录态备份也不代表当前会话仍然有效。</span></div>

      <section className="surface-card account-workspace">
        <div className="account-workspace-top">
          <div className="profile-view-tabs account-view-tabs" aria-label="凭据视图">
            <button type="button" className={view === 'active' ? 'active' : ''} onClick={() => setView('active')}>凭据列表 ({overviewUnavailable ? '—' : accounts.length})</button>
            <button type="button" className={view === 'trash' ? 'active' : ''} onClick={() => setView('trash')}>回收站 ({overviewUnavailable ? '—' : trashAccounts.length})</button>
          </div>
          <span className="account-result-count">{loadError ? '读取失败' : loading ? '读取中' : `${visibleAccounts.length} 个结果`}</span>
        </div>
        <div className="account-filter-bar">
          <label className="search-field account-search"><Icon name="search" size={14} /><input aria-label="搜索账号" value={keyword} placeholder="搜索名称、用户名、标签或环境" onChange={(event) => setKeyword(event.target.value)} /></label>
          <select className="select toolbar-select" aria-label="筛选所属环境" value={profileFilter} onChange={(event) => setProfileFilter(event.target.value)}>
            <option value="all">全部环境</option>
            {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
          <select className="select toolbar-select" aria-label="筛选账号类型" value={kindFilter} onChange={(event) => setKindFilter(event.target.value as 'all' | AccountKind)}>
            <option value="all">全部类型</option>
            {Object.entries(ACCOUNT_KIND_LABELS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
          </select>
          {(keyword || profileFilter !== 'all' || kindFilter !== 'all') && <button type="button" className="button small" onClick={resetFilters}>清除筛选</button>}
        </div>

        {loading ? <div className="empty-state compact" role="status"><h3>正在读取账号凭据…</h3></div> : loadError ? (
          <div className="empty-state compact" role="alert">
            <div className="empty-icon"><Icon name="alert" size={22} /></div>
            <h3>账号凭据读取失败</h3>
            <p>本地数据暂时无法读取，请重试；若持续失败，请联系支持并提供技术详情。</p>
            <details className="error-technical-details">
              <summary>查看技术详情</summary>
              <code>{loadError}</code>
            </details>
            <button type="button" className="button small" onClick={() => void refresh()}>重新加载</button>
          </div>
        ) : visibleAccounts.length === 0 ? (
          <div className="empty-state compact"><div className="empty-icon"><Icon name={view === 'trash' ? 'trash' : 'key'} size={22} /></div><h3>{source.length === 0 ? (view === 'trash' ? '回收站为空' : '还没有平台账号') : '没有匹配的账号'}</h3><p>{source.length === 0 ? (view === 'trash' ? '删除的账号凭据会先保留在这里。' : '点击右上角“新增账号”，添加第一个登录账号。') : '试试更换关键词、环境或账号类型。'}</p>{source.length === 0 && view === 'active' && profiles.length > 0 ? <button type="button" className="button primary" onClick={() => setEditor({})}><Icon name="plus" size={13} />新增账号</button> : source.length > 0 ? <button type="button" className="button small" onClick={resetFilters}>清除筛选</button> : undefined}</div>
        ) : (
          <div className="credential-list account-workspace-list">{visibleAccounts.map((account) => {
            const running = profileRunning(account.profileId);
            return view === 'active' ? (
              <article key={account.id} className="credential-card account-workspace-card">
                <div className={`credential-icon account-kind-${account.kind}`}><Icon name={account.kind === 'payment' ? 'shield' : account.kind === 'email' ? 'scroll' : 'key'} size={17} /></div>
                <div className="credential-info">
                  <div className="account-title-line"><strong>{account.label}</strong><span className={`account-kind-badge ${account.kind}`}>{ACCOUNT_KIND_LABELS[account.kind]}</span>{account.tags.map((tag) => <span className="account-tag" key={tag}>{tag}</span>)}</div>
                  <span className="account-username">{account.username}</span>
                  <small title={account.origin}>{account.origin}</small>
                  <div className="account-metadata">
                    <span><Icon name="layers" size={11} />{profileName(account.profileId)}<i className={running ? 'running' : ''}>{running ? '运行中' : '未运行'}</i></span>
                    <span><Icon name="check" size={11} />{loginStates[account.profileId] ? `登录态备份 · ${formatDate(loginStates[account.profileId]!)}` : '暂无登录态备份'}</span>
                    <span title={account.lastAutofillAt ? '仅表示自动填充动作完成，不代表登录成功' : undefined}><Icon name="scroll" size={11} />{account.lastAutofillAt ? `最近填充 · ${formatDate(account.lastAutofillAt)}` : '暂无填充记录'}</span>
                  </div>
                  <span className={`credential-totp${account.totp ? ' configured' : ''}`}><Icon name="shield" size={11} />{account.totp ? `已配置二步验证 · ${account.totp.digits} 位` : '未配置二步验证'}</span>
                </div>
                <div className="credential-actions">
                  <button type="button" className="button small" disabled={!running} title={running ? '在当前匹配页面填充' : '请先启动所属环境并打开登录页'} onClick={() => void autofill(account.id, false)}>填充</button>
                  <button type="button" className="button small primary" disabled={!running || !account.submitSelector} title={!account.submitSelector ? '请先在编辑中配置提交按钮选择器' : undefined} onClick={() => void autofill(account.id, true)}>填充并登录</button>
                  <button type="button" className="button small" onClick={() => setPasskeyAccount(account)}><Icon name="key" size={12} />Passkey</button>
                  <button type="button" className="button small" onClick={() => setEditor({ account })}>编辑</button>
                  <button type="button" className="icon-button danger" aria-label={`删除凭据 ${account.label}`} title="移入回收站" onClick={() => void remove(account)}><Icon name="trash" size={14} /></button>
                </div>
              </article>
            ) : (
              <article key={account.id} className="credential-card trash-credential account-workspace-card">
                <div className="credential-icon"><Icon name="key" size={17} /></div>
                <div className="credential-info"><div className="account-title-line"><strong>{account.label}</strong><span className={`account-kind-badge ${account.kind}`}>{ACCOUNT_KIND_LABELS[account.kind]}</span></div><span>{account.username}</span><small title={account.origin}>{account.origin}</small><small>所属环境：{profileName(account.profileId)}</small><small>移入时间：{account.deletedAt ? new Date(account.deletedAt).toLocaleString('zh-CN') : '未知'}</small></div>
                <div className="credential-actions"><button type="button" className="button small primary" onClick={() => void restore(account)}>恢复凭据</button><button type="button" className="button small danger" onClick={() => void deletePermanently(account)}>永久删除</button></div>
              </article>
            );
          })}</div>
        )}
      </section>

      {profiles.length === 0 && !loadError && <div className="inline-notice warning account-no-profile"><Icon name="alert" size={14} />请先创建浏览器环境，再添加平台账号。</div>}
      {editor && <AccountEditorDialog profiles={profiles} initialProfileId={profileFilter === 'all' ? undefined : profileFilter} account={editor.account} onClose={() => setEditor(undefined)} onSaved={() => { setEditor(undefined); void refresh(); }} />}
      {passkeyAccount && <PasskeyDialog account={passkeyAccount} profileName={profileName(passkeyAccount.profileId)} running={profileRunning(passkeyAccount.profileId)} onClose={() => setPasskeyAccount(undefined)} />}
    </div>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(value));
}
