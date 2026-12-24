import { useEffect, useState } from 'react';
import type {
  AdditionalAccount,
  ProfileGovernance,
  ProfileGrant,
  ProfileLockState,
  ProfileTempGrant,
  ProxyHistoryRecord,
  Uuid,
} from '@shadowedge/core';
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
  const [tab, setTab] = useState<'governance' | 'accounts' | 'grants' | 'advanced' | 'cookies'>('governance');
  const [gov, setGov] = useState<ProfileGovernance>({
    profileId,
    accountProtection: true,
    maxConcurrentUsers: 1,
  });
  const [accounts, setAccounts] = useState<AdditionalAccount[]>([]);
  const [grants, setGrants] = useState<ProfileGrant[]>([]);
  const [lockState, setLockState] = useState<ProfileLockState>({ profileId, locked: false, reason: '' });
  const [tempGrants, setTempGrants] = useState<ProfileTempGrant[]>([]);
  const [proxyHistory, setProxyHistory] = useState<ProxyHistoryRecord[]>([]);
  const [lockReason, setLockReason] = useState('');
  const [tempUserId, setTempUserId] = useState('');
  const [tempMinutes, setTempMinutes] = useState(120);
  const [cookiesJson, setCookiesJson] = useState('');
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
      const [g, a, gr, lk, tg, ph] = await Promise.all([
        window.shadowedge.api['storeGovernance:get'](profileId),
        window.shadowedge.api['additionalAccount:list'](profileId),
        window.shadowedge.api['storeGrant:listByProfile'](profileId),
        window.shadowedge.api['profileLock:get'](profileId),
        window.shadowedge.api['tempGrant:list'](profileId),
        window.shadowedge.api['profile:listProxyHistory'](profileId),
      ]);
      setGov(g);
      setAccounts(a);
      setGrants(gr);
      setLockState(lk);
      setLockReason(lk.reason);
      setTempGrants(tg);
      setProxyHistory(ph);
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
            <button type="button" className={tab === 'advanced' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('advanced')}>
              锁店 / 临时授权 / 历史 IP
            </button>
            <button type="button" className={tab === 'cookies' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('cookies')}>
              导入 Cookie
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

          {tab === 'advanced' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <strong>店铺锁（当前：{lockState.locked ? '已锁定，禁止启动' : '正常开放'}）</strong>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input value={lockReason} onChange={(e) => setLockReason(e.target.value)} placeholder="锁定原因（如：账号申诉中暂停打开）" style={{ flex: 1 }} />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() =>
                      void window.shadowedge.api['profileLock:set']({
                        profileId,
                        locked: !lockState.locked,
                        reason: lockReason.trim() || (lockState.locked ? '解除锁定' : '管理员锁定'),
                      }).then(() => {
                        setNotice(lockState.locked ? '已解锁店铺' : '已锁定店铺');
                        return reload();
                      })
                    }
                  >
                    {lockState.locked ? '解锁店铺' : '锁定店铺'}
                  </button>
                </div>
              </div>

              <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <strong>限时临时授权 ({tempGrants.length})</strong>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input value={tempUserId} onChange={(e) => setTempUserId(e.target.value)} placeholder="临时授权成员 User ID" style={{ flex: 1 }} />
                  <input type="number" min={10} max={10080} value={tempMinutes} onChange={(e) => setTempMinutes(Number(e.target.value) || 120)} style={{ width: 90 }} />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      if (!tempUserId.trim()) return;
                      void window.shadowedge.api['tempGrant:create']({
                        profileId,
                        userId: tempUserId.trim(),
                        reason: '临时访问授权',
                        durationMinutes: tempMinutes,
                      }).then(() => {
                        setTempUserId('');
                        setNotice('已签发临时访问授权');
                        return reload();
                      });
                    }}
                  >
                    签发（分钟）
                  </button>
                </div>
                {tempGrants.slice(0, 5).map((tg) => (
                  <div key={tg.id} className="muted" style={{ fontSize: 12 }}>
                    成员 <code>{tg.userId}</code> · 到期 {new Date(tg.expiresAt).toLocaleString('zh-CN')}
                  </div>
                ))}
              </div>

              <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>
                <strong>历史绑定代理记录 ({proxyHistory.length})</strong>
                {proxyHistory.length === 0 && <div className="muted" style={{ fontSize: 12 }}>暂无历史绑定记录</div>}
                {proxyHistory.slice(0, 8).map((h) => (
                  <div key={h.id} className="muted" style={{ fontSize: 12, padding: '3px 0' }}>
                    代理 <code>{h.proxyId}</code> {h.exitIp ? `(${h.exitIp})` : ''} · {new Date(h.boundAt).toLocaleString('zh-CN')}
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'cookies' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p className="muted" style={{ fontSize: 13 }}>
                支持粘贴或上传从紫鸟、飞跨、EditThisCookie / Chrome 导出的标准 JSON Cookie 数组，导入后直接写入加密登录态，打开店铺免重复过 2FA。
              </p>
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void file.text().then(setCookiesJson);
                }}
              />
              <textarea
                rows={6}
                value={cookiesJson}
                onChange={(e) => setCookiesJson(e.target.value)}
                placeholder='[{"name":"session_id","value":"...","domain":".tiktok.com","path":"/"}]'
              />
              <div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!cookiesJson.trim()}
                  onClick={() => {
                    setError(undefined);
                    setNotice(undefined);
                    void window.shadowedge.api['profile:importCookies']({ profileId, cookiesJson })
                      .then((res) => {
                        setCookiesJson('');
                        setNotice(`Cookie 导入成功：导入 ${res.importedCount} 条，跳过 ${res.skippedCount} 条（当前共 ${res.totalCookies} 条）`);
                      })
                      .catch((err) => setError(errorMessage(err)));
                  }}
                >
                  导入 Cookie 到当前店铺
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
