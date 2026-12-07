/** 每个环境启动时第一个 Tab 固定展示的出口 IP 检查页。 */
export const STARTUP_IP_CHECK_URL = 'https://api.ip.sb/ip';

/** 内置备用出口：启动时动态发现本机 HTTP/SOCKS5 代理，不对应代理库凭据。 */
export const LOCAL_BACKUP_PROXY_ID = 'builtin:local-proxy';

/** 创建环境时显式选择直连；该值只用于输入契约，不会持久化到 BrowserProfile.proxyId。 */
export const DIRECT_PROXY_ID = 'builtin:direct';

/**
 * 新建环境未显式选择主代理时的默认值：宿主机直连。
 * BrowserProfile.proxyId 仍以 undefined 表示直连，避免迁移既有数据格式。
 */
export const DEFAULT_PROFILE_PROXY_ID = DIRECT_PROXY_ID;

/** 新环境默认给直连主线路配置本机系统代理作为故障切换备用。 */
export const DEFAULT_PROFILE_BACKUP_PROXY_ID = LOCAL_BACKUP_PROXY_ID;

/** 单条主/备线路最多包含的代理节点数（含出口和内置本地代理）。 */
export const MAX_PROXY_CHAIN_NODES = 8;
