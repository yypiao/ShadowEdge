import { useEffect, useState } from 'react';
import type {
  DeviceApprovalItem,
  TeamBookmark,
  TeamExtension,
  TeamSecurityPolicy,
} from '@shadowedge/core';
import { errorMessage } from '../store.js';

export function EnterpriseSecurityDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'policy' | 'devices' | 'handover' | 'resources'>('policy');
  const [policy, setPolicy] = useState<TeamSecurityPolicy>({
    disableDevTools: true,
    urlBlocklist: [],
    urlAllowlist: [],
    domBlockRules: [],
    allowedLoginHours: {
      enabled: false,
      startTime: '09:00',
      endTime: '19:00',
      timezone: 'Asia/Shanghai',
      weekdays: [1, 2, 3, 4, 5],
    },
    requireDeviceApproval: false,
  });
  const [blockText, setBlockText] = useState('');
  const [allowText, setAllowText] = useState('');
  const [approvals, setApprovals] = useState<DeviceApprovalItem[]>([]);
  const [fromUserId, setFromUserId] = useState('');
  const [toUserId, setToUserId] = useState('');

  const [bookmarks, setBookmarks] = useState<TeamBookmark[]>([]);
  const [bmTitle, setBmTitle] = useState('');
  const [bmUrl, setBmUrl] = useState('');
  const [extensions, setExtensions] = useState<TeamExtension[]>([]);
  const [extName, setExtName] = useState('');
  const [extId, setExtId] = useState('');

  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  const loadAll = async () => {
    try {
      const [pol, dev, bms, exts] = await Promise.all([
        window.shadowedge.api['securityPolicy:get'](undefined),
        window.shadowedge.api['deviceApproval:list'](undefined),
        window.shadowedge.api['teamBookmark:list'](undefined),
        window.shadowedge.api['teamExtension:list'](undefined),
      ]);
      setPolicy(pol);
      setBlockText((pol.urlBlocklist ?? []).join('\n'));
      setAllowText((pol.urlAllowlist ?? []).join('\n'));
      setApprovals(dev);
      setBookmarks(bms);
      setExtensions(exts);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  useEffect(() => {
    if (open) void loadAll();
  }, [open]);

  if (!open) return null;

  const savePolicy = async () => {
    setError(undefined);
    setNotice(undefined);
    try {
      const next: TeamSecurityPolicy = {
        ...policy,
        urlBlocklist: blockText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        urlAllowlist: allowText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      };
      const saved = await window.shadowedge.api['securityPolicy:save'](next);
      setPolicy(saved);
      setNotice('团队安全策略已保存生效');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleHandover = async () => {
    if (!fromUserId.trim() || !toUserId.trim()) return;
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await window.shadowedge.api['member:handover']({
        fromUserId: fromUserId.trim(),
        toUserId: toUserId.trim(),
      });
      setNotice(`交接完成：转移 ${res.transferredGrants} 项店铺授权，回收 ${res.revokedActiveLeases} 个活跃租约`);
      setFromUserId('');
      setToUserId('');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="团队安全策略与公共资源">
      <div className="modal" style={{ maxWidth: 700 }}>
        <div className="modal-header">
          <h3>团队安全策略 · 离职交接 · 公共书签与插件</h3>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className={tab === 'policy' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('policy')}>
              F12 / URL / 登录时段
            </button>
            <button type="button" className={tab === 'devices' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('devices')}>
              终端审批 ({approvals.filter((a) => a.status === 'pending').length})
            </button>
            <button type="button" className={tab === 'handover' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('handover')}>
              离职一键交接
            </button>
            <button type="button" className={tab === 'resources' ? 'btn btn-primary' : 'btn'} onClick={() => setTab('resources')}>
              团队书签与插件
            </button>
          </div>

          {error && <div className="alert alert-error">{error}</div>}
          {notice && <div className="alert alert-info">{notice}</div>}

          {tab === 'policy' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={policy.disableDevTools}
                  onChange={(e) => setPolicy({ ...policy, disableDevTools: e.target.checked })}
                />
                <span>禁止普通成员打开开发者工具 (F12)，防止导出 Cookie 与抓取凭据</span>
              </label>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={policy.requireDeviceApproval}
                  onChange={(e) => setPolicy({ ...policy, requireDeviceApproval: e.target.checked })}
                />
                <span>开启新终端设备登录审批（未批准电脑禁止启动团队店铺）</span>
              </label>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  type="checkbox"
                  checked={policy.allowedLoginHours.enabled}
                  onChange={(e) =>
                    setPolicy({ ...policy, allowedLoginHours: { ...policy.allowedLoginHours, enabled: e.target.checked } })
                  }
                />
                <span>限制允许登录时段：</span>
                <input
                  value={policy.allowedLoginHours.startTime}
                  onChange={(e) =>
                    setPolicy({ ...policy, allowedLoginHours: { ...policy.allowedLoginHours, startTime: e.target.value } })
                  }
                  style={{ width: 80 }}
                />
                <span>至</span>
                <input
                  value={policy.allowedLoginHours.endTime}
                  onChange={(e) =>
                    setPolicy({ ...policy, allowedLoginHours: { ...policy.allowedLoginHours, endTime: e.target.value } })
                  }
                  style={{ width: 80 }}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>URL 拦截黑名单（每行一条关键字/路径，如 /finance/payout）：</span>
                <textarea rows={3} value={blockText} onChange={(e) => setBlockText(e.target.value)} />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>URL 允许白名单（留空则不限制，每行一条）：</span>
                <textarea rows={2} value={allowText} onChange={(e) => setAllowText(e.target.value)} />
              </label>
              <div>
                <button type="button" className="btn btn-primary" onClick={() => void savePolicy()}>
                  保存团队安全策略
                </button>
              </div>
            </div>
          )}

          {tab === 'devices' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {approvals.length === 0 && <div className="muted">暂无终端登录审批记录</div>}
              {approvals.map((item) => (
                <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', padding: 8, border: '1px solid var(--border)', borderRadius: 8 }}>
                  <div>
                    <strong>{item.deviceName || item.deviceId}</strong> ({item.platform}) · 状态：{item.status}
                    <div className="muted" style={{ fontSize: 12 }}>成员：{item.userId}</div>
                  </div>
                  {item.status === 'pending' && (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void window.shadowedge.api['deviceApproval:decide']({ approvalId: item.id, decision: 'approved' }).then(loadAll)}
                      >
                        批准
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => void window.shadowedge.api['deviceApproval:decide']({ approvalId: item.id, decision: 'rejected' }).then(loadAll)}
                      >
                        拒绝
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {tab === 'handover' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p className="muted">
                一键将离职成员名下的所有店铺授权转移给接任成员，并强制回收其正在占用的店铺租约。
              </p>
              <input value={fromUserId} onChange={(e) => setFromUserId(e.target.value)} placeholder="离职成员 User ID" />
              <input value={toUserId} onChange={(e) => setToUserId(e.target.value)} placeholder="接任成员 User ID" />
              <div>
                <button type="button" className="btn btn-primary" onClick={() => void handleHandover()}>
                  执行离职交接
                </button>
              </div>
            </div>
          )}

          {tab === 'resources' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <strong>团队共享书签 ({bookmarks.length})</strong>
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <input value={bmTitle} onChange={(e) => setBmTitle(e.target.value)} placeholder="书签名称" />
                  <input value={bmUrl} onChange={(e) => setBmUrl(e.target.value)} placeholder="https://..." />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      if (!bmTitle.trim() || !bmUrl.trim()) return;
                      void window.shadowedge.api['teamBookmark:save']({
                        title: bmTitle.trim(),
                        url: bmUrl.trim(),
                        folder: '团队常用',
                        sortOrder: bookmarks.length,
                      }).then(() => {
                        setBmTitle('');
                        setBmUrl('');
                        return loadAll();
                      });
                    }}
                  >
                    添加
                  </button>
                </div>
                {bookmarks.map((b) => (
                  <div key={b.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0' }}>
                    <span>{b.title} — <span className="muted">{b.url}</span></span>
                    <button type="button" className="btn btn-ghost" onClick={() => void window.shadowedge.api['teamBookmark:delete'](b.id).then(loadAll)}>删除</button>
                  </div>
                ))}
              </div>
              <div>
                <strong>团队统一插件 ({extensions.length})</strong>
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <input value={extName} onChange={(e) => setExtName(e.target.value)} placeholder="插件名（如：沉浸式翻译）" />
                  <input value={extId} onChange={(e) => setExtId(e.target.value)} placeholder="Chrome Extension ID" />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      if (!extName.trim() || !extId.trim()) return;
                      void window.shadowedge.api['teamExtension:save']({
                        name: extName.trim(),
                        extensionId: extId.trim(),
                        version: 'latest',
                        sourceUrl: '',
                        enabled: true,
                      }).then(() => {
                        setExtName('');
                        setExtId('');
                        return loadAll();
                      });
                    }}
                  >
                    添加
                  </button>
                </div>
                {extensions.map((ext) => (
                  <div key={ext.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0' }}>
                    <span>{ext.name} (<code>{ext.extensionId}</code>)</span>
                    <button type="button" className="btn btn-ghost" onClick={() => void window.shadowedge.api['teamExtension:delete'](ext.id).then(loadAll)}>移除</button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
