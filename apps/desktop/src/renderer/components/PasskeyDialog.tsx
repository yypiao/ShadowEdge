import { useEffect, useState } from 'react';
import type { AccountCredential, PasskeyCredentialInfo } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { errorMessage, toastError, useStore } from '../store.js';

interface Props {
  account: AccountCredential;
  profileName: string;
  running: boolean;
  onClose: () => void;
}

export function PasskeyDialog({ account, profileName, running, onClose }: Props) {
  const toast = useStore((state) => state.toast);
  const [credentials, setCredentials] = useState<PasskeyCredentialInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [waiting, setWaiting] = useState(false);
  const [deletingId, setDeletingId] = useState<string>();

  const refresh = async () => {
    try {
      setCredentials(await window.shadowedge.api['passkey:list'](account.id));
    } catch (error) {
      toastError(error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, [account.id]);

  const cancel = async () => {
    if (!waiting) return;
    try {
      await window.shadowedge.api['passkey:cancelRegistration']({ accountId: account.id });
    } catch (error) {
      toastError(error);
    }
  };

  const close = () => {
    void cancel();
    onClose();
  };

  const register = async () => {
    setWaiting(true);
    try {
      const created = await window.shadowedge.api['passkey:register']({ accountId: account.id });
      setCredentials((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      toast('info', `Passkey 已加密保存到「${profileName}」，下次启动环境会自动恢复`);
    } catch (error) {
      if (!errorMessage(error).includes('已取消')) toastError(error);
    } finally {
      setWaiting(false);
    }
  };

  const remove = async (credential: PasskeyCredentialInfo) => {
    if (!window.confirm(`永久删除 ${credential.rpId} 的这枚 Passkey 吗？网站上的对应凭据也需要另行移除，此操作无法撤销。`)) return;
    setDeletingId(credential.id);
    try {
      await window.shadowedge.api['passkey:delete']({ id: credential.id });
      setCredentials((current) => current.filter((item) => item.id !== credential.id));
      toast('info', 'Passkey 已从本机及当前浏览器验证器中删除');
    } catch (error) {
      toastError(error);
    } finally {
      setDeletingId(undefined);
    }
  };

  return (
    <div className="dialog-backdrop passkey-backdrop" onClick={close}>
      <section className="dialog-panel passkey-dialog" role="dialog" aria-modal="true" aria-label={`Passkey 管理 ${account.label}`} onClick={(event) => event.stopPropagation()}>
        <div className="dialog-heading">
          <div><h3>Passkey 通行密钥</h3><p>{account.label} · {profileName}</p></div>
          <button type="button" className="icon-button" aria-label="关闭 Passkey 管理" onClick={close}>×</button>
        </div>

          <div className="passkey-security-note"><Icon name="shield" size={17} /><div><strong>私钥只保存在本机加密存储中</strong><span>不会以明文进入网页、账号列表或日志。这里只管理 ShadowEdge 中的副本，不会替你修改网站设置。</span></div></div>

        <div className="passkey-create-panel">
          <div className="passkey-step"><span>1</span><div><strong>在所属环境打开 {account.origin}</strong><small>进入网站的账号安全或登录设置页面。</small></div></div>
          <div className="passkey-step"><span>2</span><div><strong>开始创建后，切到浏览器完成网站操作</strong><small>点击网站自己的“创建 Passkey／通行密钥”，ShadowEdge 会捕获并加密保存。</small></div></div>
          {waiting ? (
            <div className="passkey-waiting" role="status"><span className="passkey-pulse" /><div><strong>验证器已就绪，等待网站创建</strong><small>现在请切换到浏览器窗口操作。最多等待 5 分钟。</small></div><button type="button" className="button small" onClick={() => void cancel()}>取消等待</button></div>
          ) : (
            <button type="button" className="button primary passkey-register" disabled={!running || deletingId !== undefined} title={running ? undefined : '请先启动所属环境并打开对应网站'} onClick={() => void register()}><Icon name="key" size={14} />开始创建 Passkey</button>
          )}
          {!running && <p className="passkey-disabled-hint">请先启动「{profileName}」并打开 {account.origin}。</p>}
        </div>

        <div className="passkey-list-heading"><h4>本机已保存</h4><span>{loading ? '读取中…' : `${credentials.length} 枚`}</span></div>
        {!loading && credentials.length === 0 ? (
          <div className="passkey-empty"><Icon name="key" size={22} /><strong>还没有 Passkey</strong><span>完成一次网站创建后，会在这里看到站点和最近使用时间。</span></div>
        ) : (
          <div className="passkey-list">{credentials.map((credential) => (
            <article className="passkey-item" key={credential.id}>
              <div className="passkey-item-icon"><Icon name="key" size={16} /></div>
              <div><strong>{credential.userDisplayName || credential.userName || account.username}</strong><span>{credential.rpId}{credential.userName && credential.userName !== credential.userDisplayName ? ` · ${credential.userName}` : ''}</span><small>创建 {formatDate(credential.createdAt)} · 签名 {credential.signCount} 次{credential.lastUsedAt ? ` · 最近使用 ${formatDate(credential.lastUsedAt)}` : ''}</small></div>
              <button type="button" className="icon-button danger" aria-label={`删除 Passkey ${credential.rpId}`} disabled={waiting || deletingId !== undefined} onClick={() => void remove(credential)}><Icon name="trash" size={14} /></button>
            </article>
          ))}</div>
        )}
        <div className="passkey-login-hint"><Icon name="check" size={14} /><span>以后在此环境登录时，直接使用网站自己的 Passkey 入口，无需再点击“填充”。</span></div>
      </section>
    </div>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}
