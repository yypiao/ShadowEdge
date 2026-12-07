import type { BrowserProfile, ProfileGroup } from '@shadowedge/core';

export type ProfileInventorySource = Pick<BrowserProfile,
  'id' | 'name' | 'platformTag' | 'groupId' | 'tags' | 'favorite' | 'status' | 'lastUsedAt' | 'createdAt'
>;
export type ProfileInventoryGroup = Pick<ProfileGroup, 'id' | 'name'>;

const HEADERS = [
  '环境ID', '环境名称', '平台', '分组', '标签', '星标', '状态', '最近使用时间', '创建时间',
] as const;

const STATUS_LABELS: Record<ProfileInventorySource['status'], string> = {
  idle: '空闲',
  launching: '启动中',
  running: '运行中',
  error: '异常',
};

/**
 * Excel 会把以 =、+、-、@ 或控制字符开头的单元格当成公式。
 * 即使是用户自己输入的环境名和标签，也不能在打开导出文件时执行公式。
 */
function csvCell(value: string | undefined): string {
  let text = value ?? '';
  if (/^[\t\r\n ]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function buildProfileInventoryCsv(
  profiles: readonly ProfileInventorySource[],
  groups: readonly ProfileInventoryGroup[],
): string {
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const rows = profiles.map((profile) => [
    profile.id,
    profile.name,
    profile.platformTag,
    profile.groupId ? groupNames.get(profile.groupId) ?? '分组已不存在' : '未分组',
    profile.tags.join('、'),
    profile.favorite ? '是' : '否',
    STATUS_LABELS[profile.status],
    profile.lastUsedAt,
    profile.createdAt,
  ]);
  const lines = [HEADERS, ...rows].map((row) => row.map(csvCell).join(','));
  // BOM 让 Excel 正确识别 UTF-8 中文；CRLF 兼容表格软件的换行习惯。
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
