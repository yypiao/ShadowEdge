import type { Uuid } from './types.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 资源标识必须是规范 UUID；历史数据由桌面端启动迁移逐步收敛。 */
export function isUuid(value: string): value is Uuid {
  return UUID_PATTERN.test(value);
}
