# ShadowEdge 个人配置云同步规划与设计

> **2026-12-04 更新：** 项目仍处于开发测试阶段，当前只保留账号托管模式：登录后由服务端自动向设备分发 WorkspaceKey，不做旧 `recovery` 工作区、恢复密钥或旧设备迁移兼容。同步采用云端优先：同一资源的较新云端 revision 直接覆盖本地未上传修改，不新增人工冲突；本地独有资源仍会上传，不会因自动同步被删除。“用云端配置替换本机”仍是显式全量恢复，会删除本地独有资源。当前登录和启动都会执行全量对账，配置变更成功后触发合并延迟的增量上传，失败按指数退避重试，此后每小时全量对账一次。历史代理的非 UUID 本地 ID 会在桌面端启动时迁移，并同步更新环境引用；旧云端资源保留删除基线，避免迁移后被重新拉回。本文其余端到端加密、恢复密钥、设备批准和人工冲突内容属于历史设计，不代表当前实现。

状态：设计已确认，等待实施  
日期：2026-11-19  
前置依赖：用户注册与登录、个人工作区、本地配置归属  
关联文档：`docs/USER_MANAGEMENT_PLAN.md`、`docs/SECURITY.md`、`docs/ARCHITECTURE.md`

## 1. 产品目标

用户注册 ShadowEdge 账号后，可以把当前设备上的个人配置加密同步到服务端；在其他设备登录同一账号时，可以拉取并恢复配置。服务端不可用时，已存在的本地工作区仍提供完整的基础浏览器能力。

目标闭环：

```text
注册 / 登录
  → 创建个人工作区
  → 显式选择上传当前配置
  → 本地生成同步密钥并加密
  → MySQL 保存密文、版本和变更序列
  → 新设备登录并授权解密
  → 拉取到临时工作区
  → 校验引用和完整性
  → 原子切换为可用本地工作区
```

日常运行采用本地优先：

```text
UI 永远先读写本地 SQLite
  → 本地事务同时写 outbox
  → 后台同步密文变更
  → 网络失败保留本地操作并稍后重试
```

本设计将个人配置云同步提前到组织、团队和 RBAC 之前交付。

## 2. 当前事实与边界

当前已经具备：

- 本地 SQLite 中的环境、代理、分组、店铺凭据和 RPA 持久化。
- 本地 Keychain 与信封加密。
- `packages/sync` 的早期信封加密骨架。
- `packages/core` 的用户、个人工作区、认证会话和配置绑定契约。
- `macmini2` 上的 MySQL 8.4.9、`shadowedge` 数据库和独立应用账号。

当前尚未实现：

- 真实用户注册、登录和用户表。
- 本地 workspaceId 迁移与配置绑定。
- 配置正文上传、服务端同步表和增量同步 API。
- 工作区同步密钥、设备授权与恢复密钥。
- 冲突处理、删除 tombstone 和同步状态 UI。

因此，规划完成不代表账号已经创建，也不代表现有配置已经上传。

## 3. 核心设计决策

1. **本地优先，不做在线页面。** 环境列表和基础功能直接读取本地 SQLite，不等待 MySQL。
2. **服务端保存密文。** MySQL 负责密文存储、版本号、变更序列和配额，不负责读取业务配置。
3. **同步与绑定分离。** 绑定表示归属；启用同步后才上传加密配置正文。
4. **配置与登录态分离。** 第一阶段同步配置，不同步 Cookie、LocalStorage、IndexedDB、OPFS 和浏览历史。
5. **本地密文不能直接复用。** 现有密文由本机 KEK 加密，上传前必须由主进程解封并使用工作区同步密钥重新加密。
6. **空云端永远不自动清空本地。** 本地已有数据而服务端为空时，必须由用户选择上传或检查云端状态。
7. **非空本地与非空云端不自动合并。** 除已经绑定且拥有共同同步基线的工作区外，必须进入显式恢复或合并流程。
8. **冲突不静默覆盖。** 凭据、指纹、代理和 RPA 不使用简单最后写入者胜出。
9. **登录密码只负责认证。** 六位密码不能作为唯一的数据加密保障。
10. **先保证可恢复，再追求自动合并。** 第一阶段提供保留双方和人工选择，复杂字段级自动合并后续实现。

## 4. 同步范围

### 4.1 第一阶段纳入配置同步

| 资源 | 同步内容 | 说明 |
| --- | --- | --- |
| 环境分组 | 名称、颜色、排序所需的业务字段 | 不保存本地运行状态 |
| 代理 | 协议、主机、端口、用户名、标签、上游引用、故障切换配置 | 密码在主进程重新加密 |
| 浏览器环境 | 名称、平台策略、分组、代理引用、指纹、启动 URL、备注、固定内核版本 | 环境 ID 与指纹 seed 保持不变 |
| 店铺凭据 | 所属环境、origin、用户名、选择器和密码 | 全部作为加密载荷，服务端不可见 |
| RPA 工作流 | 名称、版本、节点图和输入 schema | 工作流 ID 与环境引用保持不变 |
| RPA 定时配置 | 环境引用、间隔、启用状态和定时输入 | 定时输入重新加密 |

### 4.2 第一阶段明确不同步

| 数据 | 原因与处理 |
| --- | --- |
| Cookie、LocalStorage、SessionStorage、IndexedDB、OPFS | 属于环境登录态，数据量大且冲突语义不同，后续独立做状态同步 |
| 浏览器历史、缓存和 `userDataDir` | 设备本地数据，不能当作配置覆盖 |
| 当前运行状态、PID、CDP 地址和锁 | 仅运行时有效 |
| 内核可执行文件路径和安装目录 | 各设备路径不同；只同步版本要求，本地重新解析 |
| Clash Verge 本机订阅、节点引用和 mihomo 状态 | 依赖设备上的代理软件；云端只提示需要重新选择 |
| 代理实时健康、出口 IP 检查结果和路由状态 | 每台设备重新检测 |
| RPA 运行进程、截图、日志和产物 | 后续按独立产物同步能力设计 |
| Keychain、本地 KEK、refresh token | 永不上传 |

恢复配置后，网站可能需要重新登录。UI 必须明确“配置恢复不代表登录态恢复”。

## 5. 总体架构

```text
React 渲染层
  │ 只展示同步状态、错误和冲突，不接触密钥或令牌
  ▼
Electron 主进程
  ├─ 本地业务仓储：SQLite 是唯一页面读取源
  ├─ Sync Outbox：记录本地待上传变更
  ├─ Sync Engine：推拉、重试、版本检查、恢复和冲突收口
  ├─ Sync Codec：序列化、schema 校验和引用校验
  └─ Keyring + Workspace Key：解封本地密文、重新加密同步载荷
             │ TLS + 认证会话
             ▼
Go Sync API
  ├─ 版本与 changeSeq 仲裁
  ├─ 幂等、配额和乐观锁
  └─ 密文对象与 tombstone 存储
             ▼
MySQL shadowedge
```

`packages/sync` 负责同步领域逻辑，`packages/crypto` 负责加密原语，`packages/core` 定义跨包契约。服务端和桌面端不得各自发明同步载荷结构。

## 6. 密钥与加密设计

### 6.1 为什么不能直接上传现有密文

现有代理密码、店铺密码和 RPA 输入由本机 KEK 保护，本机 KEK 保存在 Keychain。另一台设备没有该 KEK，直接上传现有密文只能形成无法恢复的备份。

首次上传必须：

1. 在主进程从本机密文解封敏感字段；
2. 生成随机 256 位工作区密钥 `WorkspaceKey`；
3. 为每个同步对象生成独立 DEK；
4. 使用同步用途和对象上下文重新加密；
5. 明文只短暂存在于主进程，写完后清理引用；
6. 本地原密文保持不变，不因为同步而重写业务数据。

### 6.2 密钥层级

```text
WorkspaceKey（客户端随机生成，服务端没有明文）
  ├─ 包裹每个同步对象的 DEK
  ├─ 由本设备私钥对应的设备公钥包裹 → MySQL 可保存密文
  └─ 由随机恢复密钥包裹 → 用户离线保存恢复材料

本机 Keychain
  └─ 保存设备私钥和本机可用的 WorkspaceKey 密文
```

要求：

- 设备私钥只在设备本机生成和保存。
- MySQL 只保存设备公钥、被包裹的 WorkspaceKey 和同步对象密文。
- 同步 AAD 必须绑定用途、格式版本、workspaceId、资源类型、资源 ID 和 revision，防止跨工作区、跨资源或跨版本重放。
- 同步密钥与登录密码、refresh token、本地 KEK 分离。
- 密钥轮换时先重新包裹 DEK，再按计划轮换 WorkspaceKey；不得在轮换过程中删除旧的可恢复副本。

### 6.3 新设备解密授权

仅知道邮箱和六位密码不能自动获得零知识明文。新设备可以采用任一方式：

1. 输入用户离线保存的随机恢复密钥；
2. 已授权设备在线批准新设备，并将 WorkspaceKey 加密给新设备公钥。

恢复密钥应使用随机高熵材料并以可校验格式展示，不能使用六位登录密码代替。找回登录密码不等于找回同步明文；如果设备密钥和恢复密钥全部丢失，服务端无法帮助解密。

这是实现“登录后可拉取”的产品边界：任何设备都可以拉取密文，但只有获得工作区密钥授权的设备才能恢复明文。

## 7. MySQL 数据设计

以下为逻辑表设计，字段名可在迁移评审中微调。

### 7.1 `sync_objects`

保存每个资源的当前密文版本：

- `workspace_id`
- `resource_type`
- `resource_id`
- `revision`：资源级单调递增版本
- `change_seq`：工作区级单调递增变更序列
- `key_version`
- `ciphertext`
- `wrapped_key`
- `iv`
- `payload_hash`：密文完整性及去重使用
- `schema_version`
- `deleted`：tombstone 标记
- `created_at` / `updated_at`

约束：

- 主键为 `(workspace_id, resource_type, resource_id)`。
- `change_seq` 在工作区内唯一。
- revision 和 changeSeq 由服务端事务分配，客户端不能自行声明全局版本。
- 密文列有明确大小上限，不接受无限大请求体。

### 7.2 `sync_workspace_state`

- `workspace_id`
- `latest_change_seq`
- `active_snapshot_id`
- `payload_schema_version`
- `sync_enabled_at`
- `created_at` / `updated_at`

### 7.3 `sync_snapshots`

用于首次上传和大版本恢复：

- `snapshot_id`
- `workspace_id`
- `idempotency_key`
- `status`：`uploading / ready / committed / aborted / expired`
- `expected_object_count`
- `received_object_count`
- `manifest_hash`
- `created_at` / `committed_at` / `expires_at`

首次上传先进入 staging，只有全部对象到齐并校验通过后才原子发布，避免其他设备看到半套配置。

### 7.4 `workspace_keys` 与 `sync_devices`

`workspace_keys` 保存密钥版本和公开元数据；`sync_devices` 保存设备 ID、公钥、被设备公钥包裹的 WorkspaceKey、授权状态和最后活跃时间。

不得在这些表保存设备私钥、恢复密钥、明文 WorkspaceKey 或登录密码。

### 7.5 可选 `sync_idempotency_keys`

保存变更请求的幂等键、请求哈希和响应摘要。相同幂等键但请求内容不同必须返回冲突，不能重复执行。

## 8. 本地 SQLite 数据设计

### 8.1 根资源归属

环境、代理、分组和 RPA 工作流增加 workspaceId。店铺凭据、定时配置等子资源通过父资源继承归属。

### 8.2 `sync_object_state`

每个同步对象记录：

- `workspace_id / resource_type / resource_id`
- `base_revision`：本地最近一次与云端一致的版本
- `base_hash`：共同基线内容哈希
- `last_synced_revision`
- `sync_state`：`clean / dirty / syncing / conflict / error`
- `last_error_code`
- `updated_at`

### 8.3 `sync_outbox`

本地业务变更与 outbox 必须在同一个 SQLite 事务中提交：

- 本地操作 ID 和幂等键
- 工作区、资源类型和资源 ID
- 操作类型：`upsert / delete`
- 本地变更序号
- 尝试次数、下次重试时间
- 最近错误码
- 创建时间

页面操作不等待上传成功。上传成功只更新同步状态，不重复执行本地业务变更。

### 8.4 `sync_conflicts`

保存冲突双方版本、原因和加密副本引用。冲突未解决前，本地可用副本继续工作，后台不得反复自动覆盖。

## 9. 首次上传流程

适用于“本地有配置，账号云端为空”。

```text
用户确认同步范围
  → 暂停环境启动、编辑、删除和 RPA 写操作
  → 创建本地 SQLite 一致性备份
  → 校验资源 ID、引用关系和 schema
  → 创建 WorkspaceKey、设备密钥和恢复材料
  → 创建服务端 uploading snapshot
  → 主进程逐资源解封并重新加密
  → 分批上传密文对象
  → 服务端核对对象数量和 manifestHash
  → 单事务发布 snapshot 与 changeSeq
  → 本地记录共同基线并标记 clean
  → 恢复业务操作
```

规则：

- 整个过程使用同一个幂等键，断网后继续或安全重启，不重复生成工作区。
- 服务端超时后先查询 snapshot 状态，不能直接假设失败并重传为新快照。
- 本地失败不影响原业务表，原本地配置继续可用。
- 发布成功而本地确认失败时，下次启动根据 snapshotId 恢复共同基线。
- 首次上传期间不切换 workspaceId，不重建环境 ID，不改变指纹。

## 10. 新设备拉取与恢复

适用于“本地没有该工作区，云端已有配置”。

```text
登录账号
  → 获取工作区清单和设备授权状态
  → 用户选择恢复到本机
  → 使用恢复密钥或设备批准解锁 WorkspaceKey
  → 下载 manifest 和固定 snapshot 的全部对象
  → 在独立临时本地工作区解密
  → 校验 schema、资源引用和密文完整性
  → 为设备生成本地 KEK 并重新写入本地密文
  → 校验环境、代理、凭据和 RPA 数量
  → 原子激活新工作区
  → 记录共同同步基线
```

恢复不能直接在现有工作区上边下载边覆盖。失败时删除的是未激活临时工作区，原本地工作区不受影响。

## 11. 本地与云端状态的启动决策

| 本地状态 | 云端状态 | 行为 |
| --- | --- | --- |
| 本地未绑定且有配置 | 云端为空 | 提示“上传当前配置”，确认后首次上传 |
| 本地为空 | 云端有配置 | 提示“恢复到本机”，授权后拉取到临时工作区 |
| 本地未绑定且有配置 | 云端也有另一套配置 | 禁止自动覆盖；选择恢复到新工作区或进入合并预览 |
| 已绑定且有共同基线 | 云端有更新 | 本地立即可用，后台增量拉取 |
| 已绑定且本地有修改 | 云端版本未变化 | 后台上传 outbox |
| 已绑定且有历史同步记录 | 云端为空 | 显示云端异常，不自动清空；重新上传需用户确认 |
| 任意已解锁个人工作区 | 服务不可用 | 本地基础功能继续，远端状态标记未知 |

“合并预览”第一阶段可以只提供整工作区复制和冲突清单，不承诺字段级自动合并。

## 12. 增量同步

### 12.1 上传

1. 本地业务事务同时写资源与 outbox。
2. Sync Engine 按依赖顺序读取 dirty 对象。
3. 客户端携带 `baseRevision` 和幂等键。
4. 服务端在 MySQL 事务中检查当前 revision。
5. 版本匹配则写入新密文、递增 revision 和 changeSeq。
6. 客户端确认后更新共同基线并清除对应 outbox。
7. 网络失败使用有上限的指数退避和抖动，离线不阻塞业务。

依赖顺序：分组和上游代理 → 代理 → 环境 → 店铺凭据 → RPA 与定时配置。删除按反向依赖执行。

### 12.2 拉取

1. 客户端提交最后确认的 `changeSeq`。
2. 服务端按 changeSeq 返回固定大小批次。
3. 客户端解密并在本地事务中应用一批变更。
4. 每批提交后更新游标，重启不会从头重复全量拉取。
5. 当前页面继续从本地 SQLite 读取，通过既有事件增量刷新。
6. 对正在运行或启动中的环境，配置更新进入待应用状态，不能中途替换指纹或代理。

## 13. 冲突处理

当上传的 `baseRevision` 与服务端当前 revision 不一致时返回冲突，不写入新版本。

第一阶段规则：

- 不自动覆盖本地，也不强制客户端接受云端。
- 保留本地版本、云端版本和共同基线版本。
- UI 只展示非敏感差异；密码和定时秘密输入默认只显示“有变化”。
- 用户可以选择保留本地、保留云端；环境、代理和工作流还可以另存副本。
- 删除与编辑冲突必须显式提示。
- 冲突解决后使用服务端最新 revision 再提交，形成新的普通版本。
- Cookie 等环境状态未来仍采用独立冲突快照机制，不能复用简单文本合并。

## 14. 删除与 tombstone

- 删除资源先写本地 tombstone 和 outbox，不直接遗忘同步元数据。
- 云端保存删除标记、revision 和 changeSeq。
- 其他设备拉取后删除对应本地资源，但保留恢复所需的历史信息。
- tombstone 默认保留 30 天，过期清理任务只删除同步元数据，不影响其他本地备份。
- 用户清空回收站、永久删除和恢复属于后续产品能力。
- 删除与离线编辑相遇时进入冲突，不允许旧客户端静默复活已删除资源。

## 15. 离线、重连与退出

### 15.1 离线可用

服务不可用、token 暂时过期或刷新失败时：

- 已解锁个人工作区继续读取本地 SQLite。
- 环境启动、代理、账密自动填充和本地 RPA 继续工作。
- 本地编辑正常写入 outbox。
- UI 显示“离线，变更将在联网后同步”，不显示“同步完成”。

### 15.2 重连

- 先刷新认证会话，再比较 manifest 和 changeSeq。
- 先拉取远端新版本并处理冲突，再上传不冲突的 outbox，降低版本竞争。
- 不因服务端空列表删除本地资源。
- 网络恢复不能自动解决需要用户选择的冲突。

### 15.3 主动退出

- 主动退出清除本设备离线账号授权和内存令牌。
- 本地数据默认保留，不自动删除。
- 是否允许退出后继续查看明文工作区必须是明确产品选择；默认重新解锁后使用。
- 未上传 outbox 不能丢弃，下次原账号解锁后继续同步。

## 16. 服务端 API 规划

```text
GET    /v1/sync/manifest
POST   /v1/sync/snapshots
PUT    /v1/sync/snapshots/:id/objects
POST   /v1/sync/snapshots/:id/commit
POST   /v1/sync/snapshots/:id/abort
GET    /v1/sync/snapshots/:id
GET    /v1/sync/changes?since=<changeSeq>&limit=<n>
POST   /v1/sync/changes
GET    /v1/sync/objects/:resourceType/:resourceId
GET    /v1/sync/devices
POST   /v1/sync/devices
POST   /v1/sync/devices/:id/approve
DELETE /v1/sync/devices/:id
POST   /v1/sync/keys/recovery
```

要求：

- 所有接口从服务端会话确定 userId 和 workspaceId，不信任请求体中的账号归属。
- 变更接口支持幂等键和乐观锁。
- manifest 不返回名称、URL、用户名或配置正文。
- 批量接口逐项返回结果，但首次快照发布必须整体原子。
- 限流、请求体上限、对象数量配额和密文大小限制在路由层执行。
- 错误使用稳定 `ShadowEdgeError` code；可重试网络与临时数据库错误明确标记。

## 17. Core 契约规划

需要在 core 增加：

- `SyncResourceType`、`SyncResourceManifestItem`
- `SyncEnvelope`、`SyncChange`、`SyncChangeBatch`
- 工作区快照及其状态（实际名称以 `core/personal-sync.ts` 为准；不是已删除的旧单环境 `SyncManager` API）
- `SyncObjectState`、`SyncOutboxItem`
- `SyncConflict`、`SyncConflictResolution`
- `SyncWorkspaceStatus`、`SyncDevice`
- 首次上传、拉取、确认、重试和冲突解决的输入输出类型

桌面 IPC 规划：

```text
sync:getStatus
sync:enablePersonal
sync:uploadCurrentWorkspace
sync:restoreWorkspace
sync:syncNow
sync:listConflicts
sync:resolveConflict
sync:listDevices
sync:approveDevice
sync:revokeDevice
```

早期 `sync:push(profileId)` / `sync:pull(profileId)` 占位已于 2026-12-02 删除，不得恢复为工作区级同步协议；实际通道以 `core/ipc.ts` 为准。

主进程事件：

```text
sync:statusChanged
sync:progress
sync:conflictDetected
sync:deviceAuthorizationRequired
```

任何事件不得携带明文秘密、WorkspaceKey、设备私钥或令牌。

## 18. 错误码规划

至少包括：

- `E_SYNC_NOT_ENABLED`
- `E_SYNC_KEY_UNAVAILABLE`
- `E_SYNC_DEVICE_NOT_AUTHORIZED`
- `E_SYNC_RECOVERY_KEY_INVALID`
- `E_SYNC_SNAPSHOT_NOT_FOUND`
- `E_SYNC_SNAPSHOT_INCOMPLETE`
- `E_SYNC_SCHEMA_UNSUPPORTED`
- `E_SYNC_REFERENCE_INVALID`
- `E_SYNC_REVISION_CONFLICT`
- `E_SYNC_IDEMPOTENCY_CONFLICT`
- `E_SYNC_REMOTE_EMPTY`
- `E_SYNC_MERGE_REQUIRED`
- `E_SYNC_PAYLOAD_TOO_LARGE`
- `E_SYNC_TEMPORARY_UNAVAILABLE`，可重试

现有 `E_SYNC_CONFLICT` 可作为通用父场景，但 UI 需要上述可区分的具体原因。

## 19. 安全、性能与可靠性要求

### 19.1 安全

- 渲染进程零网络、零密钥、零令牌。
- MySQL 中不得出现环境名称、代理用户名、店铺密码、指纹 JSON 或 RPA 明文。
- 日志不记录载荷、恢复密钥、设备私钥和完整密文。
- 同步密文不能跨 workspaceId 或 revision 重放。
- 设备撤销只影响未来授权；已导出明文无法远程收回。
- 密码重置不自动重置 WorkspaceKey，避免数据全部不可恢复。

### 19.2 性能

- 配置同步不携带浏览器状态和大产物，首版保持小载荷。
- manifest 和 changes 使用游标分页，不全表扫描后由客户端拼装。
- 首批建议每批最多 50 个对象，单对象和单请求均设硬上限。
- 上传并发保持保守，避免影响浏览器启动和本机代理。
- 本地页面加载不等待网络，后台同步有明确取消和退出收口。

### 19.3 可靠性

- 首次上传和恢复前创建本地一致性备份。
- 发布、拉取和冲突解决均支持重启恢复。
- 临时工作区未激活前不影响现有工作区。
- 不用 VACUUM、清理任务或重试删除用户唯一可用的副本。
- 云端空库、表结构缺失和版本不兼容都按异常处理，不解释为“用户没有配置”。

## 20. 实施切片

### S0：设计冻结与现状保护

- 评审本设计和密钥恢复交互。
- 保留本地优先与断网能力。
- 给现有 4 个环境、8 个代理建立迁移验收基线。
- 不修改现有业务数据。

### S1：账号与工作区前置能力

完成总计划中的 U1.2–U1.5：

- 真实注册、登录、密码重置和会话。
- 本地 workspaceId、配置归属和仓储过滤。
- 配置绑定、状态恢复与退出边界。

### S2：同步契约与密钥基础

- Core 同步契约和错误码。
- 同步 AAD 上下文、WorkspaceKey、设备密钥和恢复密钥。
- 本地 sync state、outbox、conflict 表与迁移回滚测试。
- 同步 Codec 和跨版本 schema 测试。

### S3：MySQL 同步服务

- MySQL schema、事务、revision 与 changeSeq。
- snapshot staging/commit、manifest、changes 和幂等 API。
- 设备密钥与授权 API。
- 服务端集成测试，覆盖并发、重试和跨账号隔离。

### S4：首次上传与后台增量同步

- 本地备份、范围预览和首次上传。
- outbox 推送、游标拉取、重试和状态事件。
- 当前配置不变性测试：环境 ID、指纹 seed 和引用不得漂移。
- 服务端只出现密文与最小元数据。

### S5：新设备恢复与冲突 UI

- 恢复密钥和设备批准。
- 临时工作区拉取、校验、原子激活。
- 冲突列表、保留本地、保留云端和另存副本。
- 删除 tombstone 与离线删除测试。

### S6：真实验收与发布

- 两台隔离设备或两个独立 userData 环境做端到端验收。
- 断网、服务停止、MySQL 重启、令牌过期和进程崩溃测试。
- 旧版本升级、迁移回滚与云端空库保护测试。
- 完成后再为用户开启正式同步。

## 21. 验收矩阵

### 21.1 当前配置基线

以当前本机数据为基线：

- 4 个环境全部上传并在新工作区恢复，ID 和指纹保持一致。
- 8 个代理全部恢复，主机、端口、标签、上游关系和密码可用。
- 分组、店铺凭据和 RPA 若后续新增，也按同一引用规则恢复。
- 恢复过程不产生重复环境或重复代理。
- 配置恢复后明确提示网站登录态不在本阶段范围内。

### 21.2 云端与离线

- 新空工作区可以完整拉取账号配置。
- 本地有数据、云端为空时可以显式上传。
- 本地和云端都有不同配置时不会自动覆盖或合并。
- 云端空表、空 manifest 或服务异常不会清空本地。
- 服务停止后仍能查看、编辑和启动环境。
- 离线编辑在重连后按版本上传，不丢失 outbox。
- 主动退出与网络断开具有不同锁定行为。

### 21.3 冲突与故障

- 两端同时修改同一资源会产生冲突而非静默覆盖。
- 删除与编辑冲突保留双方恢复路径。
- 首次上传在每一步中断都能幂等恢复。
- 新设备恢复失败不会影响已有本地工作区。
- 重复 commit、重复 change 和重复确认不会产生重复版本。
- 正在运行的环境不会被后台同步突然改写。

### 21.4 安全

- MySQL 抽查不包含已知环境名、代理用户名、店铺密码或 RPA 明文。
- 渲染进程无法获得 WorkspaceKey、设备私钥和 refresh token。
- 未授权新设备只能得到无法解开的密文。
- 错误恢复密钥不能解封，跨工作区密文重放不能通过认证。
- 密码重置后原授权设备仍可解密，未授权设备不能因此获得数据密钥。

## 22. 后续独立能力

以下不阻塞个人配置同步，但必须在文档和 UI 中区分：

1. Cookie、Storage、OPFS 等环境登录态同步。
2. RPA 运行产物和审计附件同步。
3. 字段级自动合并与可视化合并工具。
4. 组织成员共享、团队授权和组织密钥轮换。
5. 手机端设备批准与远程控制。
6. 同步流量、存储配额和套餐计费。

## 23. 已确认决策汇总

1. 个人配置云同步提前到组织协作之前。
2. 本地 SQLite 是基础功能的持久化读取源，MySQL 是密文同步与版本仲裁端。
3. 同步配置包括环境、代理、分组、店铺凭据、RPA 和定时配置。
4. 第一阶段不同步 Cookie、Storage、浏览历史和本机运行状态。
5. 现有本地密文必须解封后重新加密，不能直接复用。
6. WorkspaceKey 由客户端生成，登录密码不是唯一加密保障。
7. 新设备通过恢复密钥或已有设备批准获得解密能力。
8. 首次上传使用 staging + 原子发布，新设备恢复使用临时工作区 + 原子激活。
9. 本地非空与云端非空不自动合并，云端为空不自动清空本地。
10. 冲突保留双方并人工解决，不使用简单最后写入者胜出。
11. 离线编辑进入 outbox，重连后续传，不阻塞基础浏览器能力。
12. 完成真实注册、工作区迁移和同步验收后，才能宣称账号配置已同步。


---

## 24. 首期实现说明（2026-11-19）

首个可用版本已经落地本文的核心路径，具体实现与后续规划保持以下边界：

- 离线 outbox 采用“最近同步内容哈希 + 当前配置”的差异队列，重连时生成 revision/tombstone，不要求每个页面单独调用上传。
- 恢复先完整拉取、解密和校验，再在本地 SQLite 事务中原子替换；任何失败都会回滚，云端为空直接拒绝。
- 云端优先：同一资源的较新云端 revision 直接覆盖本地修改，不再写入 `sync_conflicts`；旧冲突记录会在下一次成功同步时清理。本地独有资源继续上传，显式“替换本机”才会全量删除并重建本地配置。
- Cookie、Storage、浏览历史、运行中状态、RPA 产物仍不同步。
- 启动自动同步只针对已绑定且已有本地会话的设备；离线失败不影响本地读取与启动。
- 密钥保险箱只在 macOS Keychain 保存 256 位 KEK，较长的令牌/设备密钥以带上下文密文保存，避免 `security` 交互输入长度限制。
