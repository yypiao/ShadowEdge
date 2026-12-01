import { useState } from 'react';
import type { AccountCredential, AccountKind, BrowserProfile } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError, useStore } from '../store.js';

export const ACCOUNT_KIND_LABELS: Record<AccountKind, string> = {
  ecommerce: '电商后台',
  payment: '支付',
  email: '邮箱',
  extension: '插件',
  custom: '自定义',
};

const KIND_ORDER: AccountKind[] = ['ecommerce', 'payment', 'email', 'extension', 'custom'];

interface Props {
  profiles: BrowserProfile[];
  initialProfileId?: string;
  account?: AccountCredential;
  onClose: () => void;
  onSaved: () => void;
}

export function AccountEditorDialog({ profiles, initialProfileId, account, onClose, onSaved }: Props) {
  const [profileId, setProfileId] = useState(account?.profileId ?? initialProfileId ?? profiles[0]?.id ?? '');
  const [kind, setKind] = useState<AccountKind>(account?.kind ?? 'ecommerce');
  const [label, setLabel] = useState(account?.label ?? '');
  const [origin, setOrigin] = useState(account?.origin ?? 'https://');
  const [username, setUsername] = useState(account?.username ?? '');
  const [password, setPassword] = useState('');
  const [tags, setTags] = useState(account?.tags.join(', ') ?? '');
  const [usernameSelector, setUsernameSelector] = useState(account?.usernameSelector ?? '#email');
  const [passwordSelector, setPasswordSelector] = useState(account?.passwordSelector ?? '#password');
  const [submitSelector, setSubmitSelector] = useState(account?.submitSelector ?? '');
  const [totpEnabled, setTotpEnabled] = useState(Boolean(account?.totp));
  const [totpSecret, setTotpSecret] = useState('');
  const [totpSelector, setTotpSelector] = useState(account?.totp?.selector ?? '#otp');
  const [totpDigits, setTotpDigits] = useState(String(account?.totp?.digits ?? 6));
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!profileId) return;
    setSaving(true);
    try {
      await window.shadowedge.api['account:upsert']({
        ...(account ? { id: account.id } : {}),
        profileId,
        kind,
        tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
        label: label.trim(),
        origin: origin.trim(),
        username,
        usernameSelector: usernameSelector.trim(),
        passwordSelector: passwordSelector.trim(),
        submitSelector: submitSelector.trim() || undefined,
        password,
        ...(totpEnabled ? {
          totp: {
            selector: totpSelector.trim(),
            digits: totpDigits === '8' ? 8 as const : 6 as const,
            period: 30 as const,
          },
          ...(totpSecret ? { totpSecret } : {}),
        } : account?.totp ? { disableTotp: true } : {}),
      });
      useStore.getState().toast('info', account ? '账号凭据已更新' : '平台账号已加密保存');
      onSaved();
    } catch (error) {
      toastError(error);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dialog-backdrop account-editor-backdrop" onClick={() => { if (!saving) onClose(); }}>
      <section className="dialog-panel account-editor-dialog" role="dialog" aria-modal="true" aria-label={account ? `编辑账号 ${account.label}` : '新增平台账号'} onClick={(event) => event.stopPropagation()}>
        <div className="dialog-heading">
          <div><h3>{account ? '编辑平台账号' : '新增平台账号'}</h3><p>{account ? '密码和二步密钥留空则保持不变。' : '账号归属于一个独立环境，密码保存后不可查看。'}</p></div>
          <button type="button" className="icon-button" aria-label="关闭账号编辑" disabled={saving} onClick={onClose}>×</button>
        </div>
        <form className="account-editor-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <div className="form-grid">
            <label className="field">凭据名称
              <input className="input" required value={label} placeholder="Amazon 主账号" onChange={(event) => setLabel(event.target.value)} />
            </label>
            <label className="field">账号类型
              <select aria-label="账号类型" className="select" value={kind} onChange={(event) => setKind(event.target.value as AccountKind)}>
                {KIND_ORDER.map((value) => <option key={value} value={value}>{ACCOUNT_KIND_LABELS[value]}</option>)}
              </select>
            </label>
            <label className="field">所属环境
              <select aria-label="所属环境" className="select" required disabled={saving || profiles.length === 0} value={profileId} onChange={(event) => setProfileId(event.target.value)}>
                {profiles.length === 0 && <option value="">请先创建环境</option>}
                {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
              </select>
            </label>
            <label className="field">标签（用逗号分隔）
              <input className="input" value={tags} placeholder="主账号, 美区" onChange={(event) => setTags(event.target.value)} />
            </label>
            <label className="field field-full">网站 Origin
              <input className="input" required type="url" value={origin} placeholder="https://example.com" onChange={(event) => setOrigin(event.target.value)} />
            </label>
            <label className="field">用户名
              <input className="input" required autoComplete="off" value={username} placeholder="alice@example.com" onChange={(event) => setUsername(event.target.value)} />
            </label>
            <label className="field">密码
              <input className="input" required={!account} type="password" autoComplete="new-password" value={password} placeholder={account ? '留空则保持原密码' : '保存后不可查看'} onChange={(event) => setPassword(event.target.value)} />
            </label>
          </div>

          <details className="account-autofill-settings" open={Boolean(account)}>
            <summary>自动填充设置 <span>选择器用于匹配当前网站，不会修改页面安全校验</span></summary>
            <div className="form-grid">
              <label className="field">用户名选择器
                <input className="input" required value={usernameSelector} placeholder="#email" onChange={(event) => setUsernameSelector(event.target.value)} />
              </label>
              <label className="field">密码选择器
                <input className="input" required value={passwordSelector} placeholder="#password" onChange={(event) => setPasswordSelector(event.target.value)} />
              </label>
              <label className="field field-full">提交按钮选择器（可选）
                <input className="input" value={submitSelector} placeholder="#login" onChange={(event) => setSubmitSelector(event.target.value)} />
              </label>
            </div>
          </details>

          <div className="account-totp-section">
            <label className="totp-toggle">
              <input aria-label="同时配置 TOTP 二步验证" type="checkbox" checked={totpEnabled} onChange={(event) => setTotpEnabled(event.target.checked)} />
              <span><strong>启用 TOTP 二步验证</strong><small>{account?.totp ? '取消勾选并保存将停用二步验证；密钥不会明文显示' : '自动填充登录密码后，再填充当前 30 秒验证码'}</small></span>
            </label>
            {totpEnabled && <div className="form-grid totp-fields">
              <label className="field field-full">TOTP 密钥或 otpauth:// 链接
                <input className="input" required={!account?.totp} type="password" autoComplete="new-password" value={totpSecret} placeholder={account?.totp ? '留空则保持原密钥' : 'Base32 密钥或 otpauth:// 链接'} onChange={(event) => setTotpSecret(event.target.value)} />
              </label>
              <label className="field">验证码输入框选择器
                <input className="input" required value={totpSelector} placeholder="#otp" onChange={(event) => setTotpSelector(event.target.value)} />
              </label>
              <label className="field">验证码位数
                <select aria-label="验证码位数" className="select" value={totpDigits} onChange={(event) => setTotpDigits(event.target.value)}><option value="6">6 位</option><option value="8">8 位</option></select>
              </label>
              <p className="totp-hint field-full"><Icon name="shield" size={13} />密钥独立加密保存；页面不显示密钥或实时验证码，只自动填充到匹配网站。</p>
            </div>}
          </div>
          <div className="form-footer"><span className="form-hint"><Icon name="shield" size={13} />密码与 TOTP 密钥信封加密</span><div className="form-actions"><button type="button" className="button small" disabled={saving} onClick={onClose}>{account ? '取消编辑' : '取消'}</button><button type="submit" className="button primary" disabled={saving || !profileId}>{saving ? '保存中…' : account ? '保存修改' : '加密保存'}</button></div></div>
        </form>
      </section>
    </div>
  );
}
