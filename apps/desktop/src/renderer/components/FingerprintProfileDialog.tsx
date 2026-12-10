import { useRef, useState } from 'react';
import type { BrowserProfile, FingerprintProfile } from '@shadowedge/core';
import { toastError, useStore } from '../store.js';
import { useDialogFocus } from './useDialogFocus.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
  onRotated: (profile: BrowserProfile) => void;
}

const PLATFORM_LABELS: Record<FingerprintProfile['platform'], string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

const NOISE_LABELS: Record<FingerprintProfile['canvas'], string> = {
  off: '关闭',
  noise: '噪声保护',
  block: '屏蔽',
  real: '真实值',
};

function DetailRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="fingerprint-detail-row">
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{value}</dd>
    </div>
  );
}

export function FingerprintProfileDialog({ profile, onClose, onRotated }: Props) {
  const [fingerprint, setFingerprint] = useState<FingerprintProfile>(profile.fingerprint);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose, busy);
  const geolocation = fingerprint.geolocation
    ? `${fingerprint.geolocation.latitude.toFixed(5)}, ${fingerprint.geolocation.longitude.toFixed(5)} ±${fingerprint.geolocation.accuracy}m`
    : '未固定坐标';

  const rotate = async () => {
    if (submittingRef.current) return;
    const confirmed = window.confirm(
      `为「${profile.name}」随机更换指纹吗？UA、屏幕、硬件、WebGL 和字体等核心画像会立即改变，下次启动生效；时区、语言和地理坐标会保留。此操作不能撤销。`,
    );
    if (!confirmed) return;
    submittingRef.current = true;
    setBusy(true);
    try {
      const updated = await window.shadowedge.api['fingerprint:rotate'](profile.id);
      setFingerprint(updated.fingerprint);
      onRotated(updated);
      setBusy(false);
      submittingRef.current = false;
      useStore.getState().toast('info', `「${profile.name}」的指纹已随机更换，下次启动生效`);
    } catch (error) {
      toastError(error);
      setBusy(false);
      submittingRef.current = false;
    }
  };

  return (
    <div className="dialog-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}
      onClick={() => { if (!busy) onClose(); }}>
      <div ref={dialogRef} className="dialog-panel fingerprint-dialog-panel" role="dialog" aria-modal="true"
        aria-label={`${profile.name} 的指纹详情`} onClick={(event) => event.stopPropagation()}
        style={{ width: 680, maxHeight: '85vh', overflow: 'auto', padding: 24, borderRadius: 12, background: '#fff' }}>
        <div className="fingerprint-dialog-heading">
          <div>
            <h3>指纹详情</h3>
            <p>{profile.name} · 下次启动使用当前画像</p>
          </div>
          <button type="button" data-dialog-initial-focus disabled={busy} onClick={onClose}>关闭</button>
        </div>

        <div className="fingerprint-dialog-warning" role="note">
          随机更换会改变平台看到的浏览器身份，但不会删除 Cookie、登录态或本地文件。运行中的环境需停止后才能更换。
        </div>

        <dl className="fingerprint-detail-grid">
          <DetailRow label="指纹种子" value={fingerprint.seed} mono />
          <DetailRow label="素材版本" value={fingerprint.catalogVersion} mono />
          <DetailRow label="系统平台" value={PLATFORM_LABELS[fingerprint.platform]} />
          <DetailRow label="时区 / 语言" value={`${fingerprint.timezone} · ${fingerprint.languages.join(', ')}`} />
          <DetailRow label="屏幕" value={`${fingerprint.screen.width}×${fingerprint.screen.height}，可用 ${fingerprint.screen.availWidth}×${fingerprint.screen.availHeight}，${fingerprint.screen.colorDepth}-bit，${fingerprint.screen.pixelRatio}x`} />
          <DetailRow label="窗口视口" value={`${fingerprint.viewport.width}×${fingerprint.viewport.height}`} />
          <DetailRow label="硬件" value={`CPU ${fingerprint.hardware.hardwareConcurrency} 核 · 内存 ${fingerprint.hardware.deviceMemoryGb}GB · 触控点 ${fingerprint.hardware.maxTouchPoints}`} />
          <DetailRow label="WebGL" value={`${fingerprint.webgl.vendor} / ${fingerprint.webgl.renderer}`} />
          <DetailRow label="User-Agent" value={fingerprint.userAgent} mono />
          <DetailRow label="UA-CH 平台" value={`${fingerprint.userAgentData.platform} ${fingerprint.userAgentData.platformVersion} · ${fingerprint.userAgentData.architecture} ${fingerprint.userAgentData.bitness}`} />
          <DetailRow label="地理坐标" value={geolocation} />
          <DetailRow label="媒体设备" value={`麦克风 ${fingerprint.media.audioInputs} · 摄像头 ${fingerprint.media.videoInputs} · 扬声器 ${fingerprint.media.audioOutputs}`} />
          <DetailRow label="Canvas / 音频 / 布局" value={`${NOISE_LABELS[fingerprint.canvas]} / ${NOISE_LABELS[fingerprint.audio]} / ${NOISE_LABELS[fingerprint.clientRects]}`} />
          <DetailRow label="WebRTC" value={fingerprint.webrtc.mode === 'replace' ? '替换出口信息' : fingerprint.webrtc.mode === 'disable' ? '禁用' : '真实值'} />
          <DetailRow label="字体白名单" value={`${fingerprint.fonts.families.length} 款：${fingerprint.fonts.families.join('、')}`} />
        </dl>

        <div className="dialog-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 }}>
          <button type="button" className="danger" disabled={busy || profile.status === 'running' || profile.status === 'launching'}
            onClick={() => void rotate()}>
            {busy ? '更换中…' : '随机更换指纹'}
          </button>
        </div>
      </div>
    </div>
  );
}
