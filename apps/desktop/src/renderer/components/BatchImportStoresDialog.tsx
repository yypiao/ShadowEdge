import { useState } from 'react';
import type { BatchImportRow, BatchValidationReport } from '@shadowedge/core';
import { errorMessage } from '../store.js';

function parseCsvLines(text: string): BatchImportRow[] {
  const lines = text
    .replace(/^\ufeff/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) return [];
  return lines.slice(1).map((line, index) => {
    const cols = line.split(',').map((c) => c.trim());
    const authUsers = (cols[8] ?? '')
      .split(';')
      .map((u) => u.trim())
      .filter(Boolean);
    const maxUsers = Number.parseInt(cols[9] ?? '1', 10);
    return {
      rowNumber: index + 1,
      platform: cols[0] ?? '',
      site: cols[1] ?? '',
      storeName: cols[2] ?? '',
      loginAccount: cols[3] ?? '',
      loginPassword: cols[4] ?? '',
      totpSecret: cols[5] ?? '',
      accountProtection: (cols[6] ?? 'true').toLowerCase() !== 'false',
      proxyId: cols[7] ?? '',
      authorizedUserIds: authUsers,
      maxConcurrentUsers: Number.isFinite(maxUsers) && maxUsers > 0 ? maxUsers : 1,
    };
  });
}

export function BatchImportStoresDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (createdCount: number) => void;
}) {
  const [rows, setRows] = useState<BatchImportRow[]>([]);
  const [report, setReport] = useState<BatchValidationReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  if (!open) return null;

  const handleDownloadTemplate = async () => {
    try {
      const csv = await window.shadowedge.api['profile:getBatchImportTemplate'](undefined);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'shadowedge-batch-stores-template.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    setError(undefined);
    setReport(null);
    try {
      const text = await file.text();
      const parsed = parseCsvLines(text);
      setRows(parsed);
      if (parsed.length === 0) {
        setError('模板文件中没有可导入的店铺数据行');
        return;
      }
      setLoading(true);
      const res = await window.shadowedge.api['profile:validateBatchImport']({ rows: parsed });
      setReport(res);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleCommit = async () => {
    if (!report || report.invalidRows > 0 || report.quotaExceeded || rows.length === 0) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = await window.shadowedge.api['profile:commitBatchImport']({ rows });
      onImported(res.created);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="批量导入店铺">
      <div className="modal" style={{ maxWidth: 680 }}>
        <div className="modal-header">
          <h3>批量导入店铺（单次最多 300 家）</h3>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p className="muted">
            下载固定 CSV 模板，填入所属平台、站点、店铺名、账密、2FA 密钥、账号保护、绑定代理与访问人数限制后上传校验。
          </p>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="btn" onClick={() => void handleDownloadTemplate()}>
              下载导入模板 (.csv)
            </button>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => void handleFileChange(e.target.files?.[0] ?? null)}
            />
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          {report && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div>
                解析完成：共 <strong>{report.totalRows}</strong> 条 · 有效 <strong>{report.validRows}</strong> 条 · 错误{' '}
                <strong>{report.invalidRows}</strong> 条
              </div>
              {report.quotaExceeded && report.quotaMessage && (
                <div className="alert alert-error">{report.quotaMessage}</div>
              )}
              <div style={{ maxHeight: 240, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 8 }}>
                {report.rows.map((item) => (
                  <div key={item.rowNumber} style={{ padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
                    第 {item.rowNumber} 行 · {item.storeName || '(未命名)'} — {item.valid ? '通过' : '错误'}
                    {item.errors?.map((msg) => (
                      <div key={msg} style={{ color: '#dc2626', fontSize: 12 }}>{msg}</div>
                    ))}
                    {item.warnings?.map((msg) => (
                      <div key={msg} style={{ color: '#d97706', fontSize: 12 }}>{msg}</div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || !report || report.invalidRows > 0 || report.quotaExceeded || rows.length === 0}
            onClick={() => void handleCommit()}
          >
            {loading ? '处理中...' : '确认提交导入'}
          </button>
        </div>
      </div>
    </div>
  );
}
