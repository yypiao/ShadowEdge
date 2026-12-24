import { useConsoleStore } from '../store.js';

interface LiveOpsDockProps {
  onFocusProfile: (profileId: string) => void;
  onStopProfile: (profileId: string) => void;
  onStopAll: () => void;
}

export function LiveOpsDock({ onFocusProfile, onStopProfile, onStopAll }: LiveOpsDockProps) {
  const { profiles, runtimeByProfile, selectProfile } = useConsoleStore();
  const activeEntries = Object.entries(runtimeByProfile).filter(
    ([, rt]) => rt.status === 'running' || rt.status === 'launching',
  );
  if (activeEntries.length === 0) return null;

  return (
    <div className="live-dock-wrap" aria-label="本机多开实时运行舱">
      <div className="glass-panel live-dock">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            paddingRight: 12,
            borderRight: '1px solid var(--border-subtle)',
            flexShrink: 0,
          }}
        >
          <span className="led led-cyan" />
          <span style={{ fontWeight: 650, fontSize: 12 }}>实时运行舱</span>
          <span className="badge badge-cyan mono">{activeEntries.length} 台</span>
        </div>

        <div className="dock-items">
          {activeEntries.map(([profileId, rt]) => {
            const profile = profiles.find((p) => p.id === profileId);
            const failover = Boolean(
              rt.proxyStatus &&
                (rt.proxyStatus.active === 'backup' ||
                  rt.proxyStatus.active === 'partial-backup' ||
                  rt.proxyStatus.switchedHostCount > 0),
            );
            return (
              <div
                key={profileId}
                className="dock-pill"
                style={{ borderColor: failover ? 'rgba(245,158,11,0.42)' : 'rgba(56,189,248,0.3)' }}
                onClick={() => selectProfile(profileId)}
              >
                <span className={`led ${failover ? 'led-amber' : 'led-cyan'}`} />
                <span style={{ fontWeight: 600, maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {profile?.name ?? profileId.slice(0, 8)}
                </span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                  {rt.status === 'launching' ? '闸门启动中' : rt.exitIp ?? '运行中'}
                </span>
                {rt.status === 'running' && (
                  <>
                    <button
                      type="button"
                      className="btn-sm"
                      style={{
                        border: 0,
                        background: 'var(--cyan-soft)',
                        color: 'var(--cyan)',
                        padding: '2px 6px',
                        fontSize: 11,
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onFocusProfile(profileId);
                      }}
                    >
                      聚焦
                    </button>
                    <button
                      type="button"
                      aria-label="停止该设备"
                      style={{
                        border: 0,
                        background: 'transparent',
                        color: 'var(--ink-3)',
                        padding: '0 4px',
                        fontSize: 14,
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onStopProfile(profileId);
                      }}
                    >
                      ×
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>

        <button type="button" className="btn btn-sm btn-danger" onClick={onStopAll}>
          安全全停
        </button>
      </div>
    </div>
  );
}
