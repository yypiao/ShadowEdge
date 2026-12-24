# 钧界（ShadowEdge）全云端 Web 控制台与极薄客户端架构设计

- 日期：2026-12-23
- 状态：设计稿（待评审确认后进入开发）
- 关联文档：
  - [CONSOLE_UI_REDESIGN.md](CONSOLE_UI_REDESIGN.md) — 新版 Web 控制台视觉与交互设计方案
  - [ARCHITECTURE.md](ARCHITECTURE.md) — 现有本地优先架构基线
  - [SECURITY.md](SECURITY.md) — 现有安全基线与威胁模型
  - [BILLING_PRODUCT_PLAN.md](BILLING_PRODUCT_PLAN.md) — 后续商业化与配额规划

---

## 1. 背景与核心目标

当前桌面端（`apps/desktop`）将完整 React 控制台打包在 Electron 应用内，且环境、代理、分组、账号凭据和 RPA 的权威数据源都在本机 SQLite，云端仅承担个人加密同步与内核分发。该形态带来三个核心痛点：

1. **功能迭代受制于客户端发版**：哪怕只调整页面交互、新增运营功能或商业化入口，都需要用户下载更新安装包。
2. **团队协作与资产商业化耦合过重**：多端共享店铺、防并发双开、云端直接购买环境套餐与托管代理设备，若继续以本地 SQLite 为主数据源，同步冲突和本地配额守卫会极度复杂。
3. **重壳成本高**：Electron + 自研补丁 Chromium 双运行时带来冗余体积与内存开销，长期需要向「自研 Chromium 主壳 + 轻量本地引擎」演进。

### 确立的架构原则（已拍板）

1. **分两步演进**：
   - **Step 1（本次改革）**：保持单窗口极薄 Electron 壳直接加载远程 Web 控制台（不做 Electron 多标签壳），完成**全云端控制面 + 精简稳定本地桥接协议**，立刻实现业务高频热发布。
   - **Step 2（终局换壳）**：去掉 Electron，改用「自研 Chromium 主控浏览器 + 内置官方扩展 + Local Daemon」实现**同一套 `LocalBridgeApi` 契约**，实现 Web 与 Go 服务端零改动平滑切换。
2. **服务端托管信封加密**：由 Go 服务端托管主 KEK 包裹工作区/资源 DEK，以 AES-256-GCM 密文落库，满足团队多人共享店铺、平台托管代理隐藏原始密码、跨设备无缝开店的需求。
3. **强制联网登录管理**：打开客户端即进入登录页，登录后管理云端资源；不保留“未登录离线创建/编辑”分支，但**已运行的店铺隔离设备在短时断网或控制台刷新时绝不中断**，关窗登录态支持本机安全缓存与断网自动续传。
4. **商业化边界清晰**：本次将环境、代理、分组、账号凭据与 RPA 模板迁上云端并**预留购买扩展点**；支付、订单、套餐商城与上游 IP 自动采购放到后续独立迭代，届时纯 Web + Go 服务端发版，**客户端零升级**。

---

## 2. 目标架构总览

系统严格收敛为「**云端控制面**」与「**本地执行面**」两层，中间通过**传输无关的 `LocalBridgeApi`** 解耦：

```mermaid
flowchart TB
  subgraph Cloud["云端控制面（高频迭代，秒级发布）"]
    Web["apps/web\n远程 Web 控制台\nhttps://app.juejie.xxx"]
    Server["apps/server\nGo 控制面 API + 租约锁 + 托管加密"]
    DB[("MySQL 8\n权威业务库 + 密文凭据 + 租约")]
    Obj[("对象存储 / S3\n登录态加密快照 + 内核安装包")]
    Web -->|"HTTPS REST / SSE"| Server
    Server --> DB
    Server --> Obj
  end

  subgraph Bridge["传输无关桥接层（LocalBridgeApi v1）"]
    Proto["Step 1: Electron Preload (严格 Origin 白名单)\nStep 2: Chromium 内置扩展 Native Messaging → Local Daemon"]
  end

  subgraph Local["本地执行面（低频稳定，专注多实例隔离）"]
    Engine["Local Engine\n会话同步 · 启动闸门 · 租约心跳 · Outbox 续传"]
    Relay["本地代理中继池\n多跳前置链 · 主备自动故障切换 · Clash Verge"]
    Sec["安全执行器\nCDP 密码代填 · Passkey · 本地加密缓存"]
    K1["隔离店铺设备 #1\n自研 Chromium + 独立 userDataDir + 独立端口"]
    K2["隔离店铺设备 #2\n自研 Chromium + 独立 userDataDir + 独立端口"]
    KN["隔离店铺设备 #N\n..."]
    Engine --> Relay
    Engine --> Sec
    Engine --> K1 & K2 & KN
    Relay --> K1 & K2 & KN
  end

  Web <-->|"能力协商 + 本地原语调用 + 状态事件推送"| Proto
  Proto <--> Engine
  Engine -->|"HTTPS (Launch Bundle / Lease / State / Kernel)"| Server
```

### 职责划分红线

| 能力域 | 归属 | 说明 |
| :--- | :--- | :--- |
| 登录/注册、组织与成员 RBAC、通知、公告 | **云端（Web + Go）** | 随时改 UI 和流程，无需发客户端 |
| 店铺环境、分组、标签、平台策略、审计日志、RPA 模板 | **云端（Web + Go）** | MySQL 为唯一事实源，彻底淘汰复杂本地双向同步 |
| 代理资产库（自带代理 + 未来平台购买设备） | **云端（Web + Go）** | 密码经服务端托管信封加密存储；平台代理不向 Web 暴露明文 |
| 店铺运行租约锁、未来套餐配额与购买 | **云端（Web + Go）** | 服务端统一校验，防多端双开与越权 |
| 自研 Chromium 多实例启动、隔离与内核热更新 | **本地执行面** | 每店独立进程、独立 `userDataDir`、独立 `auth-token`、版本锁定 |
| 本地多跳代理中继、主备自动故障切换、Clash 节点联动 | **本地执行面** | Chromium 仅连本机 `127.0.0.1:<随机端口>`，防泄漏 |
| 启动闸门（指纹自洽 + 出口真实探测 + 地理对齐） | **本地执行面** | 在用户真实出口网络下执行，确保「环境不变脸」 |
| 密码自动填充、Passkey 虚拟认证器、本地 RPA/CDP 执行 | **本地执行面** | 凭据密文由本地引擎直接向服务端拉取并在主进程注入页面，**明文不经过 Web 渲染层** |
| 登录态加密快照（Cookie / LocalStorage / IndexedDB / OPFS） | **云端存储 + 本地加密缓存** | 按 `stateGeneration` 增量比对；命中本地缓存 0 下载秒启；断网关窗入 Outbox 续传 |

---

## 3. 传输无关的 `LocalBridgeApi` 契约设计（为 Step 2 去 Electron 铺路）

### 3.1 设计原则

1. **严禁暴露任何业务 CRUD 通道**：原 `packages/core/src/ipc.ts` 的 90+ 个通道中，所有 `profile:create/update/delete`、`proxy:list/upsert`、`organization:*`、`audit:list` 全部移至 Go HTTP API，**`LocalBridgeApi` 仅保留 ~20 个长期稳定的本地执行原语**。
2. **传输层完全抽象**：Web 端只依赖 `window.juejieBridge` 接口（含 `invoke(method, payload)` 与 `subscribe(event, handler)`）。
   - **Step 1**：由 Electron `preload` 在白名单 Origin 注入，底层走 `ipcRenderer`。
   - **Step 2**：由自研 Chromium 内置官方扩展在白名单 Origin 注入，底层走 Chrome Native Messaging（或带配对密钥的本机 Unix Socket / Loopback WS）连向 Local Daemon。
   - 切换壳时，`apps/web` 和 `apps/server` **零业务改动**。
3. **能力协商（Capability Handshake）**：Web 永远可能比部分老客户端版本新。启动后 Web 第一时间调用 `runtime:getCapabilities`，按 `capabilities` 集合渐进启用功能；遇到老客户端不支持的新本地能力，仅在触发该功能时温和引导升级，**绝不白屏或强制弹窗阻断使用**。

### 3.2 `LocalBridgeApi` 契约清单（定义于 `packages/core/src/local-bridge.ts`）

```ts
export interface LocalBridgeCapabilities {
  bridgeVersion: string;           // e.g. "1.0.0"
  shellKind: 'electron-thin' | 'chromium-daemon';
  appVersion: string;
  platform: 'macos' | 'windows' | 'linux';
  arch: 'arm64' | 'x64';
  deviceId: Uuid;                  // 本机持久化设备 ID
  features: ReadonlyArray<
    | 'profile.launch.v1'
    | 'proxy.chain.v1'
    | 'proxy.failover.v1'
    | 'proxy.clashVerge.v1'
    | 'account.autofill.v1'
    | 'passkey.v1'
    | 'rpa.local.v1'
    | 'kernel.update.v1'
    | 'migration.localWorkspace.v1'
  >;
}

export interface LocalBridgeApi {
  // 1. 壳、能力与登录态绑定
  'runtime:getCapabilities': () => LocalBridgeCapabilities;
  'runtime:syncAuthSession': (input: {
    apiBaseUrl: string;
    accessToken: string;
    refreshToken: string;
    session: AuthSessionInfo;
  }) => { boundWorkspaceId: Uuid; activeProfileIds: Uuid[] };
  'runtime:clearAuthSession': (input?: { forceCloseActive?: boolean }) => void;
  'runtime:listActive': () => ActiveProfileRuntimeView[];

  // 2. 多店铺隔离设备生命周期（由本地引擎直接拿服务端 Launch Bundle 或接收短时票据）
  'profile:launch': (input: {
    profileId: Uuid;
    launchTicket: string;          // 服务端签发的一次性启动票据，本地引擎凭此换取完整启动包与租约
    ignoreProxyCheck?: boolean;
  }) => LaunchResult;
  'profile:launchMany': (input: {
    items: Array<{ profileId: Uuid; launchTicket: string; ignoreProxyCheck?: boolean }>;
    concurrency?: number;          // 默认 3，防止批量拉起打爆带宽与 CPU
  }) => Array<Result<LaunchResult, ErrorPayload>>;
  'profile:focus': (profileId: Uuid) => void;
  'profile:close': (profileId: Uuid) => void;
  'profile:closeMany': (profileIds: Uuid[]) => Array<Result<{ profileId: Uuid }, ErrorPayload>>;

  // 3. 运行态代理与分流控制
  'profile:getProxyStatus': (profileId: Uuid) => ProfileProxyStatus;
  'profile:restorePrimaryProxy': (profileId: Uuid) => ProfileProxyStatus;
  'profile:checkProxyChain': (profileId: Uuid) => ProfileProxyChainStatus;
  'profile:listDownloads': (profileId: Uuid) => ProfileDownloadItem[];
  'profile:openDownloadsFolder': (profileId: Uuid) => void;
  'profile:showDownloadInFolder': (input: { profileId: Uuid; downloadId: string }) => void;

  // 4. 本地代理探测与 Clash Verge 联动
  'proxy:checkRoute': (input: {
    proxyId: Uuid;
    upstreamIds?: Uuid[];
    mode?: ProxyCheckMode;
    probeTicket: string;           // 服务端签发的临时探测票据，本地引擎拉取加密代理凭据执行探测
  }) => ProxyHealth;
  'proxy:checkDraft': (input: ProxyCredentialInput) => ProxyHealth;
  'clashVerge:listNodes': () => ClashVergeNode[];

  // 5. 安全代填、Passkey 与本地 RPA（敏感明文永不经由 Web）
  'account:autofill': (input: {
    profileId: Uuid;
    accountId: Uuid;
    autofillTicket: string;        // 本地引擎凭票据向服务端换取一次性密文并在主进程直接 CDP 注入
    submit?: boolean;
  }) => AccountAutofillResult;
  'passkey:register': (input: { profileId: Uuid; accountId: Uuid }) => PasskeyCredentialInfo;
  'passkey:cancelRegistration': (input: { accountId: Uuid }) => void;
  'rpa:run': (input: { workflowId: Uuid; profileIds: Uuid[]; inputs?: Record<string, unknown> }) => RpaRun[];
  'rpa:startRecording': (input: { profileId: Uuid; startUrl: string }) => RpaRecordingState;
  'rpa:stopRecording': (profileId: Uuid) => RpaRecordingResult;
  'rpa:cancel': (runId: Uuid) => void;
  'rpa:openArtifact': (input: { runId: Uuid; uri: string }) => void;

  // 6. 内核状态与静默升级
  'kernel:getStatus': () => KernelRuntimeStatus;
  'kernelUpdate:getState': () => KernelUpdateState;
  'kernelUpdate:check': () => KernelUpdateState;
  'kernelUpdate:download': (input: KernelUpdateVersionInput) => KernelUpdateState;
  'kernelUpdate:installPending': () => KernelUpdateState;
  'kernelUpdate:cancel': () => KernelUpdateState;

  // 7. 存量老本地 SQLite 数据一键上云（迁移期保留）
  'migration:inspectLocal': () => LocalMigrationSummary;
  'migration:uploadLocal': (input: { includeLoginStates: boolean }) => LocalMigrationResult;
}
```

### 3.3 单向事件推流（`LocalBridgeEvents`，节流合并推送）

| 事件名 | 载荷 | 用途 |
| :--- | :--- | :--- |
| `runtime:profileStatus` | `{ profileId, status, stage?, detail?, exitIp?, leaseExpiresAt? }` | 启动 4 阶段实时进度、运行态、退出状态 |
| `runtime:proxyRouteChanged` | `ProfileProxyStatus` | 主备切换、临时故障主机、恢复倒计时（200ms 节流合并） |
| `runtime:stateSyncChanged` | `{ profileId, status: 'uploading' \| 'synced' \| 'queued_offline' \| 'error', generation? }` | 关窗快照上传及断网 Outbox 续传状态 |
| `runtime:rpaProgress` | `{ runId, profileId, step, percent, status }` | 本地 RPA 实时进度（取代原 1 秒轮询） |
| `runtime:kernelUpdate` | `KernelUpdateState` | 内核下载百分比与安装状态 |
| `runtime:sessionRevoked` | `{ reason: 'token_expired' \| 'lease_revoked' \| 'switched', profileIds?: Uuid[] }` | 权限撤销或会话失效通知 Web 跳转/提示 |

---

## 4. Go 服务端云端主数据模型与 API（`apps/server`）

承接现有 MySQL Migration `ID: 1..8`（见 [db.go](file:///Users/mac/ShadowEdge/apps/server/internal/store/db.go)），新增 **Migration 9 (`cloud_control_plane_resources`)** 与 **Migration 10 (`profile_leases_and_audit`)**。

### 4.1 统一资源归属作用域（兼容个人工作区 + 团队组织）

所有云端业务表统一采用 `owner_type ENUM('personal','organization')` + `owner_id CHAR(36)`，与 [BILLING_PRODUCT_PLAN.md](file:///Users/mac/ShadowEdge/docs/BILLING_PRODUCT_PLAN.md) 中的 `BillingOwner` 严格一致：
- 个人模式：`owner_type = 'personal'`, `owner_id = personal_workspace_id`
- 团队模式：`owner_type = 'organization'`, `owner_id = org_id`（结合 `organization_memberships` 与 `organization_profile_group_grants` 校验 RBAC + 分组 ACL）

### 4.2 核心 MySQL 表结构设计（Migration 9 & 10）

1. **`cloud_profile_groups`**：店铺分组（`id`, `owner_type`, `owner_id`, `name`, `color`, `sort_order`, `created_at`, `updated_at`, `deleted_at`）
2. **`cloud_proxies`**（预留平台购买代理设备字段）：
   - 基础连接：`id`, `owner_type`, `owner_id`, `label`, `protocol`, `host`, `port`, `username`, `provider ('manual'|'clash-verge')`, `external_ref`, `tags_json`
   - 托管加密凭据：`secret_ciphertext`, `secret_wrapped_key`, `secret_iv`, `key_version`（AES-256-GCM，AAD 绑定 `owner_id + proxy_id + purpose='proxy-secret'`）
   - **商业化扩展预留**：
     - `source ENUM('byo','managed') NOT NULL DEFAULT 'byo'`（自带代理 vs 平台购买设备）
     - `secret_visible BOOLEAN NOT NULL DEFAULT TRUE`（平台托管设备置为 `FALSE`，Web 端永不回传密码且禁止编辑连接串）
     - `expires_at DATETIME(3) NULL`（平台设备有效期；到期后禁启但不删数据）
     - `provider_ref VARCHAR(160) NULL`（未来上游供应商实例引用）
   - 最近探测快照（仅展示，启动闸门仍以本地实时探测为准）：`last_health_json`, `last_checked_at`
3. **`cloud_profiles`**（店铺隔离设备权威表）：
   - `id`, `owner_type`, `owner_id`, `group_id`, `name`, `notes`, `platform_tag`, `platform_site_id`, `tags_json`, `favorite`, `display_order`
   - 身份与内核：`kernel`, `kernel_version`, `fingerprint_json`（不可变 `seed` + `catalogVersion` + `portraitVersion` + 地理纠偏）, `appearance_json`, `startup_urls_json`
   - 代理链配置：`proxy_id`, `proxy_upstream_ids_json`, `backup_proxy_id`, `backup_proxy_upstream_ids_json`, `proxy_failover_json`, `proxy_resource_routes_json`
   - 版本与商业化预留：
     - `revision BIGINT NOT NULL DEFAULT 1`（每次编辑递增，用于运行中实例提示「配置已变更，重启生效」）
     - `billing_status ENUM('active','frozen') NOT NULL DEFAULT 'active'`（未来套餐到期冻结用）
     - `deleted_at DATETIME(3) NULL`（软删除进回收站，彻底删除才释放额度）
4. **`cloud_accounts`**（店铺登录凭据库）：
   - `id`, `owner_type`, `owner_id`, `profile_id`, `label`, `site_origin`, `username_masked`, `username_ciphertext`, `password_ciphertext`, `totp_ciphertext`, `wrapped_key`, `iv`, `key_version`, `last_autofilled_at`, `deleted_at`
   - **安全铁律**：Web 列表接口仅返回脱敏 `username_masked` 与元数据，**不提供明文密码返回接口**；点击「自动填充」时，Web 向服务端申请短时 `autofill_ticket`（有效期 30 秒，绑定 `userId + deviceId + profileId + accountId`），由本地引擎持票据拉取并直接通过 CDP 注入页面。
5. **`cloud_rpa_workflows`**：云端共享 RPA 工作流定义与版本。
6. **`profile_leases`**（多端防双开租约锁）：
   - `profile_id CHAR(36) PRIMARY KEY`
   - `owner_type`, `owner_id`, `holder_user_id`, `holder_device_id`, `holder_device_name`, `lease_token_hash`
   - `profile_revision BIGINT`（记录启动时的配置版本）
   - `acquired_at`, `heartbeat_at`, `expires_at`（默认 90 秒，本地引擎每 30 秒续租一次）
   - `status ENUM('active','revoked')`（管理员踢下线或员工被禁时标为 `revoked`，下一次心跳通知本地引擎安全收尾并关窗）
7. **`cloud_audit_events`**：统一操作审计（支持组织级与个人级查询，包含哈希链校验字段 `prev_hash`, `event_hash`）。

### 4.3 服务端托管信封加密模型

```text
环境变量 SYNC_MASTER_KEY (32-byte Master KEK, 支持按 key_version 轮换)
  └─ HKDF-SHA256 派生用途子密钥
        ├─ 包裹 Owner Workspace DEK（用于登录态快照 profile_state_checkpoints）
        └─ 包裹 Per-Resource DEK（一代理一 DEK / 一账密一 DEK）
              └─ AES-256-GCM (AAD = owner_id | resource_type | resource_id | purpose)
                    └─ 密文落库 MySQL
```

- **权限控制**：员工只需具备该店铺的 `profile:launch` 权限，即可由服务端在签发 `launch-bundle` 时解封并封装给本地引擎，实现「团队共享开店但操作员看不到账号密码和平台代理密码」。
- **零明文日志**：Go 服务端与本地引擎所有日志继续强制走脱敏过滤器。

### 4.4 关键 HTTP API 概览（`/v1/...`）

| 分组 | 端点 | 说明 |
| :--- | :--- | :--- |
| 资产管理 | `GET/POST/PATCH/DELETE /v1/profiles`, `/v1/profile-groups`, `/v1/proxies`, `/v1/accounts`, `/v1/rpa/workflows` | Web 控制台直连；`POST /v1/profiles` 内置 `checkEntitlement()` 钩子 |
| 启动票据 | `POST /v1/profiles/{id}/launch-ticket` & `POST /v1/profiles/launch-tickets/batch` | Web 点击启动时调用，校验权限/配额/租约冲突，返回 30s 短时 `launchTicket` |
| 启动包兑换 | `POST /v1/runtime/launch-bundle` | **仅本地引擎调用**：凭 `launchTicket` + `deviceId` 原子抢占租约，返回完整 `BrowserProfile`、代理链解密凭据、云端最新登录态 `stateGeneration` |
| 租约心跳与释放 | `POST /v1/runtime/leases/{profileId}/heartbeat` / `DELETE /v1/runtime/leases/{profileId}` | 30s 续租；返回 `revoked` 或 `configOutdated` 标志 |
| 管理员强行接管 | `POST /v1/profiles/{id}/lease/force-release` | 仅 `owner/admin`，释放异常卡死租约或强制下线 |
| 登录态云快照 | 复用并扩展现有 `/v1/personal-sync/profile-states` → `/v1/profile-states` | 支持 `owner_type/owner_id`，返回按 `stateGeneration` 排序的密文快照元数据与下载 |
| 代填/探测票据 | `POST /v1/accounts/{id}/autofill-ticket`, `POST /v1/runtime/autofill-payload`, `POST /v1/proxies/{id}/probe-ticket` | 隔离敏感凭据，Web 仅传递票据，本地引擎兑换执行 |
| 存量迁移 | `POST /v1/migration/import-local` | 幂等导入老本机 SQLite 的分组、代理、环境与凭据 |

---

## 5. 多店铺隔离设备运行链路与容错机制

### 5.1 完整启动时序（单台 & 批量多开）

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 / Web 控制台
  participant S as Go 服务端
  participant L as 本地执行引擎
  participant C as 自研 Chromium 隔离进程

  U->>S: POST /v1/profiles/{id}/launch-ticket
  S->>S: 校验 RBAC + Entitlement + 租约是否空闲
  S-->>U: 返回 launchTicket (30s 有效)
  U->>L: bridge.invoke('profile:launch', { profileId, launchTicket })
  L->>S: POST /v1/runtime/launch-bundle (deviceId + launchTicket)
  S->>S: 原子写入 profile_leases
  S-->>L: 返回 LaunchBundle (配置 + 代理链凭据 + 云端最新 stateGeneration)

  L-->>U: 事件 stage=1 [指纹一致性审计]
  L->>L: runLaunchGate(): auditFingerprint()
  L-->>U: 事件 stage=2 [登录态同步检查]
  alt 本地缓存 stateGeneration < 云端最新
    L->>S: 下载最新加密登录态快照并校验 hash
  else 本地已是最新
    L->>L: 0 下载，直接复用本机加密快照
  end

  L-->>U: 事件 stage=3 [代理链路探测与地理对齐]
  L->>L: 真实探测主/备链路出口 IP、时区、坐标与平台区域闸门
  L-->>U: 事件 stage=4 [启动隔离代理中继与补丁内核]
  L->>L: 启动独立 127.0.0.1 多跳/主备中继 + 签发 60s auth-token
  L->>C: 启动独立 Chromium (--user-data-dir=<workspace>/<profileId>)
  L-->>U: 事件 status=running (exitIp, leaseExpiresAt)
  loop 每 30 秒
    L->>S: lease heartbeat
  end
```

### 5.2 关键容错保障

1. **Web 刷新 / 关闭窗口 ≠ 杀掉已开店铺**：所有 `BrowserKernel` 实例、代理中继、租约心跳由本地主进程（Step 2 为 Local Daemon）托管；Web 刷新后调 `runtime:listActive()` 立即恢复完整实时状态。
2. **短时断网容错**：
   - 运行中的店铺继续通过本地代理中继正常工作；
   - 关窗时先在本地捕获 Cookie/LocalStorage/IndexedDB/OPFS 加密快照落盘，再尝试上传 Go 服务端；若断网，写入本机持久化 Outbox 队列，网络恢复后自动指数退避补传，**绝不丢失店铺登录态**；
   - 本地壳在主控制台无法连通时展示极简离线应急面板：支持查看/聚焦/安全关闭当前已在运行的店铺、排查系统代理设置、重试连接云端。
3. **跨账号/跨工作区本地隔离**：
   - 本地目录结构升级为 `<userData>/workspaces/<ownerId>/profiles/<profileId>` 与 `<userData>/workspaces/<ownerId>/state-cache.db`；
   - 切换登录账号或退出登录前，若检测到 `activeProfileIds.length > 0`，强制提示先安全保存快照并关闭全部运行中设备，杜绝跨账号进程或缓存串线。
4. **批量多开性能优化**：
   - `profile:launchMany` 先由 Web 一次调 `/v1/profiles/launch-tickets/batch` 拿全量票据；
   - 本地引擎按默认并发度 `3` 执行「快照下载 + 代理探测」，Chromium 进程拉起按小步长错峰启动，避免 CPU/磁盘尖峰。

---

## 6. 安全基线修订（对比现有 `docs/SECURITY.md`）

引入远程 Web 控制台后，原「不加载任何远程 URL 到应用窗口」约束修订为**受控远端白名单安全模型**：

1. **严格 Origin 绑定**：
   - Electron 主窗口与 Preload 强校验 `url.origin === ALLOWED_CONSOLE_ORIGIN`（生产环境仅允许固定 HTTPS 域名，开发期通过显式环境变量开放 `localhost`）；
   - `will-navigate` 和 `setWindowOpenHandler` 拦截所有非白名单导航，一律交系统浏览器打开，绝不允许在持有 Bridge 的 WebContents 内跳转到第三方站点。
2. **远程 XSS 纵深防御**：
   - 远程 Web 强制严格 CSP（禁用 `unsafe-inline` / `unsafe-eval`，限定 `connect-src` 仅官方 API 域名）；
   - `LocalBridgeApi` 绝不暴露任意 Shell 执行、任意文件读写、原始凭据读取接口；
   - 账号密码和 `secretVisible=false` 的平台代理密码**全程不经由 Web 渲染层**，由本地引擎凭一次性票据直接向服务端兑换并在主进程内存使用后即清零；
   - 高危本地动作（内核包手动覆盖、全量数据迁移、强行关闭所有运行中店铺）由本地引擎二次校验参数或弹原生确认。
3. **传输与会话安全**：
   - 生产环境强制 HTTPS；Refresh Token 仅持久化在本地加密存储中，Web 内存仅持有短期 Access Token（或 HttpOnly Secure Cookie + 本地引擎独立设备会话）。

---

## 7. 存量本地数据迁移方案（保护老用户与现有环境）

针对当前已在本机 SQLite 运行的环境（如“英国 POP”等存量店铺）：

1. 首次登录新版 Web 控制台后，前端自动调用 `bridge.invoke('migration:inspectLocal')` 检测旧 `shadowedge.db` 是否存在未迁移数据；
2. 若存在，弹出清晰引导抽屉，展示本机待迁移的环境数、分组数、代理数、账号凭据数及本地登录态快照数；
3. 用户点击「一键迁入当前云端空间」：
   - 本地引擎解密读出旧库资源，经幂等接口 `POST /v1/migration/import-local` 上传至 Go 服务端（保留原 UUID、指纹 `seed` 和 `catalogVersion`，**保证老环境指纹 100% 不变脸**）；
   - 若勾选迁移登录态，同步上传本机最新加密快照作为云端 `generation = 1`；
   - 迁移完成后给旧库打上 `migrated_to_cloud_at` 标记，保留原文件为只读备份，不破坏性删除。

---

## 8. 分阶段实施路线与验收清单

### Step 1（本次改革：单窗口极薄 Electron 壳 + 全云端控制面）

| 阶段 | 核心交付 | 关键验收标准 |
| :--- | :--- | :--- |
| **Phase 1A：契约先行** | 在 `packages/core` 定义 `LocalBridgeApi`、`CloudApi` 领域扩展类型（含 `source/expiresAt/secretVisible/billingStatus`）与新错误码 | `pnpm typecheck && pnpm test` 全绿；无任何循环依赖 |
| **Phase 1B：Go 服务端云端主库** | MySQL Migration 9 & 10；Profiles / Groups / Proxies / Accounts / RPA / Audit CRUD；托管信封加密；`profile_leases`；`launch-bundle` 与 `autofill-ticket`；`import-local` 迁移接口 | Go 单元测试 + MySQL 集成测试全绿；验证租约防双开、`secretVisible=false` 脱敏、跨组织越权拒绝 |
| **Phase 1C：独立 Web 控制台 (`apps/web`)** | 搭建独立 Vite + React 工程，落地 [CONSOLE_UI_REDESIGN.md](CONSOLE_UI_REDESIGN.md) 的高技术感视觉与交互；对接 Go API + `LocalBridgeApi` 适配器 + 强制登录门禁 + 老数据一键上云 | 覆盖加载、空态、错态、断网、租约冲突、能力降级、键盘 `⌘K` 与焦点可访问性测试 |
| **Phase 1D：Electron 极薄壳改造 (`apps/desktop`)** | 精简主进程仅保留 Local Engine；单窗口加载远程 Web URL + 白名单 Preload；按 `ownerId` 隔离本地目录；离线应急页；打包配置更新 | **真实 Electron 用户闭环验收**：登录 → 迁移/新建店铺 → 多开 3+ 个隔离设备 → 刷新网页状态无损 → 模拟断网关窗恢复续传 → 切账号拦截保护；逐张核查关键状态截图 |

### Step 2（后续：去 Electron 终局形态，与商业化并行）

1. 将 `apps/desktop/src/main` 的 Local Engine 剥离为独立后台进程 **JueJie Local Daemon**（无 Electron 依赖，支持 macOS/Windows 托盘与单实例锁）。
2. 在自研 Chromium 打包一个极简官方内置扩展，仅对 `https://app.juejie.xxx` 注入同一套 `window.juejieBridge`（底层走 Native Messaging 连接 Local Daemon）。
3. 桌面启动入口直接拉起 Local Daemon + 主控 Chromium 打开 `https://app.juejie.xxx/login`（天然获得原生浏览器多标签体验，安装包体积砍半，**`apps/web` 和 `apps/server` 零业务改动**）。
