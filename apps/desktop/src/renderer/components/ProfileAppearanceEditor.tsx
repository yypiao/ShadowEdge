import {
  DEFAULT_PROFILE_APPEARANCE,
  getProfileDisplayName,
  PROFILE_APPEARANCE_COLOR_VALUES,
  PROFILE_APPEARANCE_COLORS,
  PROFILE_APPEARANCE_ICON_GLYPHS,
  PROFILE_APPEARANCE_ICON_LABELS,
  PROFILE_APPEARANCE_ICONS,
  resolveProfileAppearance,
} from '@shadowedge/core/profile-appearance';
import type { ProfileAppearance } from '@shadowedge/core/profile-appearance';
import junjieMark from '../assets/junjie-mark.png';

export function ProfileInstanceIcon({
  name,
  appearance,
  compact = false,
}: {
  name: string;
  appearance?: ProfileAppearance;
  compact?: boolean;
}) {
  const resolved = resolveProfileAppearance({ appearance });
  const color = PROFILE_APPEARANCE_COLOR_VALUES[resolved.color];
  const label = getProfileDisplayName({ name, appearance });
  return (
    <span className={`profile-instance-icon${compact ? ' compact' : ''}`} role="img" aria-label={`实例标识：${label}`}>
      <span className="profile-instance-symbol" style={{ background: resolved.icon === 'chrome' || resolved.icon === 'junjie' ? '#f8f9fb' : color }} aria-hidden="true">
        {resolved.icon === 'junjie'
          ? <img className="profile-junjie-mark" src={junjieMark} alt="" />
          : resolved.icon === 'chrome'
            ? <span className="profile-chrome-mark"><span /></span>
            : PROFILE_APPEARANCE_ICON_GLYPHS[resolved.icon]}
      </span>
      {!compact && <span className="profile-instance-label" style={{ background: color }}>{label}</span>}
    </span>
  );
}

interface Props {
  value: ProfileAppearance;
  fallbackName: string;
  onChange: (value: ProfileAppearance) => void;
}

export function ProfileAppearanceEditor({ value, fallbackName, onChange }: Props) {
  const appearance = { ...DEFAULT_PROFILE_APPEARANCE, ...value };
  return (
    <section className="profile-appearance-editor" aria-label="实例个性化">
      <div className="profile-appearance-heading">
        <div>
          <h4>实例个性化</h4>
          <p>在程序坞和任务切换器中快速找到这个浏览器实例。</p>
        </div>
        <span>仅本机显示</span>
      </div>
      <div className="profile-appearance-body">
        <div className="profile-appearance-preview">
          <ProfileInstanceIcon name={fallbackName || '未命名环境'} appearance={appearance} />
          <span>图标预览</span>
        </div>
        <div className="profile-appearance-controls">
          <label>任务栏短名称（可选）
            <input
              aria-label="实例短名称"
              value={appearance.label ?? ''}
              maxLength={24}
              placeholder={fallbackName || '默认使用环境名称'}
              onChange={(event) => onChange({ ...appearance, label: event.target.value })}
            />
          </label>
          <div className="profile-appearance-option profile-appearance-icon-option">
            <span>图标</span>
            <div className="profile-icon-options" role="group" aria-label="实例图标">
              {PROFILE_APPEARANCE_ICONS.map((icon) => (
                <button
                  type="button"
                  key={icon}
                  className="profile-appearance-choice"
                  aria-label={PROFILE_APPEARANCE_ICON_LABELS[icon]}
                  aria-pressed={appearance.icon === icon}
                  title={PROFILE_APPEARANCE_ICON_LABELS[icon]}
                  onClick={() => onChange({ ...appearance, icon })}
                >
                  {icon === 'junjie'
                    ? <img className="profile-junjie-mark" src={junjieMark} alt="" />
                    : icon === 'chrome'
                      ? <span className="profile-chrome-mark"><span /></span>
                      : PROFILE_APPEARANCE_ICON_GLYPHS[icon]}
                </button>
              ))}
            </div>
          </div>
          <div className="profile-appearance-option">
            <span>主题色</span>
            <div className="profile-color-options" role="group" aria-label="实例主题色">
              {PROFILE_APPEARANCE_COLORS.map((color) => (
                <button
                  type="button"
                  key={color}
                  className="profile-appearance-choice"
                  aria-label={`主题色 ${color}`}
                  aria-pressed={appearance.color === color}
                  title={color}
                  style={{ background: PROFILE_APPEARANCE_COLOR_VALUES[color] }}
                  onClick={() => onChange({ ...appearance, color })}
                >{appearance.color === color ? '✓' : ''}</button>
              ))}
            </div>
          </div>
        </div>
      </div>
      <p className="profile-appearance-note">正在运行的实例保存后立即更新程序坞图标；固定窗口标识在下次启动时更新。</p>
    </section>
  );
}
