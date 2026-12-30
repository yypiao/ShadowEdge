/** 浏览器实例的本地外观标识；不参与指纹生成，也不会暴露给业务网页。 */
export const PROFILE_APPEARANCE_ICONS = [
  'junjie', 'chrome', 'briefcase', 'store', 'globe', 'star', 'rocket', 'camera', 'chat', 'heart',
] as const;
export type ProfileAppearanceIcon = (typeof PROFILE_APPEARANCE_ICONS)[number];

export const PROFILE_APPEARANCE_COLORS = [
  'blue', 'purple', 'teal', 'green', 'orange', 'red', 'pink', 'slate',
] as const;
export type ProfileAppearanceColor = (typeof PROFILE_APPEARANCE_COLORS)[number];

export interface ProfileAppearance {
  icon: ProfileAppearanceIcon;
  color: ProfileAppearanceColor;
  /** 程序坞 / 任务切换器中的短名称；留空时使用环境名称。 */
  label?: string;
}

export const PROFILE_APPEARANCE_COLOR_VALUES: Readonly<Record<ProfileAppearanceColor, string>> = {
  blue: '#6574e8',
  purple: '#8b5fbf',
  teal: '#258f91',
  green: '#35936f',
  orange: '#c77a32',
  red: '#c85b67',
  pink: '#bd648f',
  slate: '#526174',
};

export const PROFILE_APPEARANCE_ICON_LABELS: Readonly<Record<ProfileAppearanceIcon, string>> = {
  junjie: '铜葫芦 Tonghulu',
  chrome: '浏览器',
  briefcase: '商务',
  store: '店铺',
  globe: '全球',
  star: '收藏',
  rocket: '增长',
  camera: '内容',
  chat: '客服',
  heart: '生活',
};

export const PROFILE_APPEARANCE_ICON_GLYPHS: Readonly<Record<ProfileAppearanceIcon, string>> = {
  junjie: '',
  chrome: '',
  briefcase: '💼',
  store: '🏪',
  globe: '🌍',
  star: '⭐',
  rocket: '🚀',
  camera: '📷',
  chat: '💬',
  heart: '💜',
};

export const DEFAULT_PROFILE_APPEARANCE: Readonly<ProfileAppearance> = {
  icon: 'junjie',
  color: 'blue',
};

export function resolveProfileAppearance(
  profile: { appearance?: ProfileAppearance },
): ProfileAppearance {
  return { ...DEFAULT_PROFILE_APPEARANCE, ...profile.appearance };
}

export function getProfileDisplayName(
  profile: { name: string; appearance?: ProfileAppearance },
): string {
  return profile.appearance?.label?.trim() || profile.name;
}
