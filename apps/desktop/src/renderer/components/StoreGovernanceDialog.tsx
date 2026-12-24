import { useEffect, useState } from 'react';
import type { AdditionalAccount, ProfileGovernance, ProfileGrant, Uuid } from '@shadowedge/core';
import { errorMessage } from '../store.js';

export function StoreGovernanceDialog({
  profileId,
  profileName,
  onClose,
}: {
  profileId: Uuid;
  profileName: string;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'governance' | 'accounts' | 'grants'>('governance');
  const [gov, setGov] = useState<ProfileGovernance>({
    profileId,
    accountProtection: true,
    maxConcurrentUsers: 1,
  });
  const [accounts, setAccounts] = useState<AdditionalAccount[]>([]);
  const [grants, setGrants] = useState<ProfileGrant[]>([]);
  const [label, setLabel] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totpSecret, setTotpSecret] = useState('');
  const [grantUserIds, setGrantUserIds] = useState('');
  const [includeAdditional, setIncludeAdditional] = useState(true);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  const reload = async () => {
    try {
      const [g, a, gr] = await Promise.all([
        window.shadowedge.api['storeGovernance:get'](profileId),
        window.shadowedge.api['additionalAccount:list'](profileId),
        window.shadowedge.api['storeGrant:listByProfile'](profileId),
      ]);
      setGov(g);
      setAccounts(a);
      setGrants(gr);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  useEffect(() => {
    void reload();
  }, [profileId]);

  const handleSaveGov = async () => {
    setError(undefined);
    setNotice(undefined);
    try {
      const saved = await window.shadowedge.api['storeGovernance:save']({
        profileId,
        accountProtection: gov.accountProtection,
        maxConcurrentUsers: gov.maxConcurrentUsers,
      });
      setGov(saved);
      setNotice('已保存账号保护与并发访问人数限制');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleAddAccount = async () => {
    if (!label.trim()) return;
    setError(undefined);
    try {
      await window.shadowedge.api['additionalAccount:upsert']({
        profileId,
        label: label.trim(),
        username: username.trim(),
        password,
        totpSecret: totpSecret.trim(),
        accountProtection: true,
      });
      setLabel('');
      setUsername('');
      setPassword('');
      setTotpSecret('');
      setNotice('已加密保存附加账号与 2FA 密钥');
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleGrant = async () => {
    const userIds = grantUserIds
      .split(/[\s,;]+/)
      .map((u) => u.trim())
      .filter(Boolean);
    if (userIds.length === 0) return;
    setError(undefined);
    try {
      await window.shadowedge.api['storeGrant:grantMembers']({
        profileId,
        userIds,
        includeAdditionalAccounts: includeAdditional,
      });
      setGrantUserIds('');
      setNotice('已更新店铺授权成员');
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="店铺治理与成员授权">
      <div className="modal" style={{ maxWidth: 640 }}>
        <div className="modal-header">
          <h3>店铺治理与成员授权 — {profileName}</h3>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className={tab === 'governance' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('governance')}>
              账号保护与并发
            </button>
            <button type="button" className={tab === 'accounts' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('accounts')}>
              附加账号与 2FA ({accounts.length})
            </button>
            <button type="button" className={tab === 'grants' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('grants')}>
              授权成员 ({grants.length})
            </button>
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          {notice && <div className="alert alert-info">{notice}</div>}

          {tab === 'governance' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="checkbox"
                  checked={gov.accountProtection}
                  onChange={(e) => setGov({ ...gov, accountProtection: e.target.checked })}
                />
                <span>开启账号保护（禁止普通成员修改登录账号或导出 Cookie，防串号关联）</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>同时访问人数限制：</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={gov.maxConcurrentUsers}
                  onChange={(e) => setGov({ ...gov, maxConcurrentUsers: Number(e.target.value) || 1 })}
                  style={{ width: 90 }}
                />
              </label>
              <div>
                <button type="button" className="btn btn-primary" onClick={() => void handleSaveGov()}>
                  保存设置
                </button>
              </div>
            </div>
          )}

          {tab === 'accounts' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {accounts.map((acc) => (
                <div key={acc.id} style={{ display: 'flex', justifyContent: 'space-between', padding: 8, border: '1px solid var(--border)', borderRadius: 8 }}>
                  <div>
                    <strong>{acc.label}</strong> ({acc.username || '无用户名'})
                    <div className="muted" style={{ fontSize: 12 }}>
                      密码：{acc.hasSecret ? '已加密托管' : '未填'} · 2FA：{acc.hasTotp ? '已托管自动填充' : '未配置'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void window.shadowedge.api['additionalAccount:delete']({ profileId, accountId: acc.id }).then(reload)}
                  >
                    删除
                  </button>
                </div>
              ))}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="名称（如：店铺邮箱 / 收款后台）" />
                <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="登录账号" />
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="密码（信封加密存储）" />
                <input value={totpSecret} onChange={(e) => setTotpSecret(e.target.value)} placeholder="二步验证 TOTP 密钥（选填）" />
              </div>
              <div>
                <button type="button" className="btn btn-primary" onClick={() => void handleAddAccount()}>
                  添加附加账号 / 2FA
                </button>
              </div>
            </div>
          )}

          {tab === 'grants' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {grants.map((g) => (
                <div key={g.id} style={{ padding: 8, border: '1px solid var(--border)', borderRadius: 8 }}>
                  成员 ID: <code>{g.userId}</code> · 同步附加账号：{g.includeAdditionalAccounts ? '是' : '否'}
                </div>
              ))}
              <input
                value={grantUserIds}
                onChange={(e) => setGrantUserIds(e.target.value)}
                placeholder="输入待授权成员 User ID（多个用逗号分隔）"
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="checkbox"
                  checked={includeAdditional}
                  onChange={(e) => setIncludeAdditional(e.target.checked)}
                />
                <span>同步授权店铺关联附加账号</span>
              </label>
              <div>
                <button type="button" className="btn btn-primary" onClick={() => void handleGrant()}>
                  确认授权成员
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
