# 订阅、收费与配额技术设计

- 日期：2026-12-04
- 状态：规划稿，尚未进入开发
- 目标客户：中国大陆个人卖家、小团队与企业客户
- 适用产品：ShadowEdge / 钧界桌面端、Go 服务端与后续运营后台

> 套餐、购买流程、发票和运营策略见 [订阅收费产品规划](BILLING_PRODUCT_PLAN.md)。

## 1 技术架构

### 1.1 模块划分

继续遵守“Core 契约先行”：

- `packages/core/src/billing.ts`：套餐、价格、订单、支付、权益、用量、发票和错误详情类型。
- `packages/core/src/errors.ts`：新增计费错误码；已有 `E_QUOTA_EXCEEDED` 可复用。
- `packages/core/src/ipc.ts`：先增加 `IpcApi` 方法、通道数组和 `billing:changed` 事件。
- `apps/server/internal/billing/`：计费领域服务、状态机、权益计算、配额登记和审计。
- `apps/server/internal/payment/`：微信、支付宝、对公/手动支付适配器。
- `apps/server/internal/httpapi/billing_handlers.go`：登录用户 API。
- `apps/server/internal/httpapi/billing_webhook_handlers.go`：平台回调。
- `apps/server/internal/httpapi/admin_billing_handlers.go`：内部运营 API。
- `apps/desktop/src/main/services/billing-client.ts`：主进程计费 API 与权益缓存。
- `apps/desktop/src/main/services/entitlement-guard.ts`：本地配额和功能守卫。
- `apps/desktop/src/renderer/pages/BillingPage.tsx`：套餐、订单、账单和发票页面。
- `apps/desktop/src/renderer/components/CheckoutDialog.tsx`：支付状态、二维码、取消、重试和异常恢复。

不把支付 SDK、商户密钥或回调验签逻辑放入 Electron 渲染层。支付平台 SDK 优先选择官方或维护活跃的 Go 实现，并锁定版本。

### 1.2 数据流

```text
React 账单页
  → window.shadowedge.api['billing:*']
  → Electron 主进程 BillingClient / EntitlementGuard
  → Go 登录 API
  → 订单、权益、配额 MySQL 事务

微信/支付宝服务器
  → 公网 HTTPS Webhook
  → 原始请求体验签、事件去重、金额核对
  → 订单状态机与权益更新
  → 每日账单对账兜底
```

### 1.3 数据模型建议

新增 migration，不修改历史 migration。现有个人工作区和组织需要回填计费账户。

#### `billing_accounts`

- `id`
- `personal_workspace_id` / `organization_id`，两者恰好一个非空，并分别唯一
- `customer_type`：`personal` / `enterprise`
- `status`
- `created_at` / `updated_at`

保留外键。注册个人工作区或创建组织时同事务创建计费账户；历史数据通过 `INSERT ... SELECT` 回填。

#### `plans` 与 `plan_prices`

- 套餐代码：`free`、`personal`、`team`、`enterprise`
- 价格 ID、套餐代码、周期、币种 `CNY`、单位金额（分）
- 包含环境数、成员数、每成员设备数等额度快照
- 功能开关 JSON、排序、上下架状态、生效起止时间
- 价格版本不可原地修改；订单保存价格和额度快照

#### `orders` 与 `order_items`

- 订单号、计费账户、订单类型、渠道、状态
- 总金额、退款金额、币种、价格版本
- 幂等键、过期时间、支付时间、完成时间
- 平台交易号、创建人、备注、创建/更新时间
- 订单项保存名称、数量、单价、总额和额度快照

#### `payment_attempts` 与 `payment_webhook_events`

- 支付尝试关联订单、渠道、平台预支付 ID、状态和过期时间
- Webhook 以 `(provider, event_id)` 唯一去重
- 保存事件类型、处理状态、尝试次数、错误摘要和处理时间
- 不保存不必要的完整支付敏感信息；日志只使用订单号/交易号

#### `refunds`

- 退款单号、订单、平台退款号、金额、状态、原因、操作人、完成时间

#### `subscriptions`

- 计费账户、套餐代码、来源（线上订单/合同/手动授权）
- 状态：`active`、`grace`、`expired`、`refunded`
- 当前周期开始/结束、宽限截止、是否自动续费
- 权益版本、最近订单、创建/更新时间

首版没有自动续费时，`auto_renew=false`，但仍用订阅/期限记录表达“某个套餐有效期到何时”。

#### `entitlements`

每个计费账户一行，保存当前有效投影：

- `plan_code`、`status`、`version`
- `limits_json`：如 `profiles`、`members`、`devices_per_member`
- `features_json`：如 `personal_sync`、`team_sharing`、`audit_retention_days`
- `period_start`、`period_end`、`grace_until`
- `source_type`、`source_id`
- `updated_at`

权益变更必须递增 `version`，并写 `entitlement_events` 或 `billing_audit_logs`。客户端可比较版本，避免旧缓存覆盖新状态。

#### `quota_reservations`

- 计费账户、指标类型、资源 ID、设备 ID
- 状态：`pending`、`active`、`released`
- 过期时间、创建/确认/释放时间
- `(account_id, metric, resource_id)` 唯一
- 对 `(account_id, metric, status)` 建索引

环境、成员、设备可共用该表，也可在各自领域表中实现；并发创建时必须通过事务、行锁或原子计数保证不超限。

#### `invoice_requests`

- 计费账户、关联订单（可空以支持企业合同）、抬头类型、抬头、税号、邮箱
- 金额、状态、发票号码、文件引用、驳回原因、审核人、开具时间

### 1.4 订单状态机

建议状态：

```text
pending_payment → paid → fulfilled
pending_payment → expired / canceled
pending_confirmation → paid → fulfilled   （对公转账）
paid / fulfilled → refund_pending → refunded / partially_refunded
```

约束：

- 只有服务端可以推进状态。
- 每次 Webhook 处理使用事件唯一键和数据库行锁。
- `paid` 与 `fulfilled` 分开，允许“已扣款但开通失败”被补偿任务重试。
- 已支付金额必须与订单应付金额一致；部分支付、币种不符和商户号不符进入异常。
- 订单取消不等于平台交易关闭；取消前应查询平台状态，防止用户仍可付款。
- 所有状态迁移记录时间、来源和事件 ID。

### 1.5 对外 HTTP API

由服务端从登录会话推导个人工作区，并校验组织成员身份；不接受客户端随意传入他人的 `accountId`。

首版建议：

```text
GET  /v1/billing/plans?scope=personal|organization
GET  /v1/billing/overview?scope=personal|organization
GET  /v1/billing/entitlement?scope=personal|organization
POST /v1/billing/orders
GET  /v1/billing/orders/:orderId
GET  /v1/billing/orders
POST /v1/billing/orders/:orderId/cancel
POST /v1/billing/invoices
GET  /v1/billing/invoices
POST /v1/billing/entitlements/refresh

POST /v1/billing/webhooks/wechat
POST /v1/billing/webhooks/alipay

GET  /v1/admin/billing/accounts/:accountId
POST /v1/admin/billing/accounts/:accountId/grants
POST /v1/admin/billing/orders/:orderId/mark-paid
POST /v1/admin/billing/orders/:orderId/refund
POST /v1/admin/billing/invoices/:invoiceId/review
```

创建订单输入使用可辨识联合，例如：

- `scope: 'personal'`
- `scope: 'organization'` + `orgId`
- `priceId`
- `quantity`
- `channel: 'wechat_native' | 'alipay_page' | 'bank_transfer'`
- `idempotencyKey`

Webhook 路由不要求用户 JWT，但必须读取原始请求体并验证平台签名；不能使用普通 JSON 解析后的重新序列化内容验签。

### 1.6 Core IPC 契约

建议增加：

```text
billing:getPlans
billing:getOverview
billing:getEntitlement
billing:createOrder
billing:getOrder
billing:listOrders
billing:cancelOrder
billing:requestInvoice
billing:listInvoices
billing:refreshEntitlement
```

事件：

```text
billing:changed { accountId, version }
```

`billing:manage` 仅控制购买、订单和发票等敏感操作；普通成员可以读取当前套餐和剩余额度，用于理解为什么无法邀请或使用功能，但不能看到财务明细。

### 1.7 桌面端守卫与离线缓存

主进程保存服务端签名的权益快照，建议使用非对称签名：

- 服务端私钥只存在服务器或密钥管理系统；
- 桌面端内置公钥，无法自行签发更长有效期或更高额度；
- 快照包含账户、套餐、额度、功能、版本、到期时间、宽限截止和 `jti`；
- 每次成功拉取后原子写入本地缓存，损坏或签名失败时重新拉取；
- 离线时只信任未过期且签名有效的缓存，超过离线宽限后降级为免费/受限状态。

接入点：

1. `profile:create` / `profile:createMany`：检查并登记环境额度；批量操作返回逐项 `Result<T>`，明确哪些成功、哪些因配额失败。
2. `profile:launch`：检查功能开关、到期/宽限状态和必要的并发限制；不要在 React 按钮层单独判断。
3. RPA 调度器和其他启动入口：必须复用同一个 launch guard，避免绕过。
4. 组织邀请：服务端检查成员席位和 `billing:manage`/成员管理权限。
5. 设备激活：服务端检查设备额度。
6. 代理流量：未来在网关和计量服务截断，不能只依赖桌面端。

配额错误复用 `E_QUOTA_EXCEEDED`，`details` 至少包含：

```json
{
  "metric": "profiles",
  "used": 3,
  "limit": 3,
  "scope": "personal",
  "upgradeRequired": true
}
```

UI 据此直接显示“已达上限”和可升级套餐，而不是只报笼统失败。

## 2 页面与交互要求

新增“套餐与账单”页面，个人工作区和组织共用组件但显示不同计费主体。

必须覆盖：

- 当前套餐、有效期、宽限状态、环境/成员/设备用量；
- 套餐对比和升级入口；
- 订单确认、数量、金额、支付方式和协议勾选；
- 微信二维码/支付宝跳转、支付倒计时、支付结果轮询；
- 支付成功、处理中、失败、取消、二维码过期和结果未知；
- 对公转账账户信息、订单号备注和“等待财务确认”状态；
- 订单列表、空状态、失败状态、重试和重复提交防护；
- 发票抬头表单、税号校验、审核状态和驳回原因；
- 非所有者的无权限状态，提示联系组织所有者；
- 服务离线、权益缓存过期、支付服务不可用；
- 到期、超额、退款后的受限状态，以及续费、导出和备份入口；
- 运营手动授权/退款等危险操作的二次确认和审计反馈。

交互要求：

- 支付按钮点击后立即进入处理中并禁用，防止重复下单。
- 轮询在弹窗关闭、支付完成、取消或页面卸载后停止。
- 订单结果未知时优先“查询支付结果”，不要让用户盲目重复付款。
- 金额、周期、自动续费状态和退款规则在支付前清晰展示。
- 所有关键状态支持键盘操作、焦点管理和屏幕阅读器标签。
- 复用现有按钮、弹窗、表格、Toast、间距和设计 token，不另起一套视觉风格。

## 3 分阶段实施计划

### M0：商业与定价准备

- 明确签约主体、支付产品、发票和退款流程。
- 访谈目标个人与企业，确认环境数、席位和可接受的年付价格。
- 确定首版套餐数量、免费额度、到期保留策略。
- 输出可对外展示的套餐页和付费协议。

**退出标准**：支付进件已提交或明确可用替代方案；SKU 和配额不再随时变化。

### M1：可售卖的手动/对公版本

- Core 契约、错误码和 IPC 通道。
- 计费账户迁移与历史数据回填。
- 套餐价格、订单、订阅期限、权益投影和审计。
- 运营手动确认收款、延期和加量。
- 桌面套餐页、权益缓存、环境创建配额和到期提示。
- 组织成员/设备额度的基础校验。

**业务价值**：可以先向企业客户签合同、对公收款并开通，不依赖在线支付。

### M2：个人在线自助支付

- 微信 Native/扫码与支付宝电脑网站/扫码适配。
- 订单幂等、支付回调、签名验证、订单查询和超时关单。
- 桌面收银台、二维码/跳转、轮询和异常恢复。
- 退款后台与每日对账的最小闭环。
- 支付成功后的权益刷新和重复通知处理。

**退出标准**：真实小额支付、重复回调、乱序回调、过期后支付和退款均有测试与处理记录。

### M3：续费、发票与财务运营

- 到期提醒、宽限、降级和超额引导。
- 个人发票申请与运营开具；企业合同/先票后款流程。
- 运营搜索、订单异常处理、对账差异处理和审计查询。
- 完整埋点和经营指标，但不采集环境名称、店铺数据、账号或密码。

### M4：团队商业化与按量能力

- 组织环境/席位配额与团队账单主体完善。
- 环境包、成员包等附加包。
- 团队共享环境、凭据和审计达到可售标准后再正式推广团队版。
- 若转售代理，单独建设流量包、上游对账、实时用量和超额截断。
- 当优惠、proration、复杂计费和用量评级成为主要维护负担时，再评估 Lago 等计费引擎；权益中心仍保留在 ShadowEdge。

若按 1 名 Go、1 名 Electron/React、测试和产品支持并行，M1–M3 可按约 6–8 周规划；支付审核、合同和发票流程是外部关键路径。只有一名全栈开发时应相应延长，不应通过压缩支付异常测试来赶进度。

## 4 测试与发布验收

### 4.1 自动化测试

Go 服务端：

- 金额整数、价格快照和人民币格式化；
- 订单全部合法/非法状态迁移；
- Webhook 验签、重复事件、乱序事件、金额不符和商户不符；
- 并发回调只开通一次；
- 续费时间、到期、宽限、退款和权益版本；
- 并发邀请/环境登记不突破上限；
- 历史个人工作区和组织的计费账户回填；
- 订单查询和发票接口的越权访问。

桌面端：

- 权益签名、缓存损坏、过期、离线和版本回退；
- 免费版第 4 个环境被拦截，批量创建返回逐项结果；
- 所有 RPA/调度启动入口都经过同一配额守卫；
- 非所有者不能购买、查看财务明细或申请组织发票；
- 支付轮询停止、重复点击、取消和结果未知恢复。

提交前至少执行：

```bash
pnpm typecheck
pnpm test
pnpm test:server
```

### 4.2 真实 Electron 页面验收（强制）

不能只用 handlers、HTTP 测试或截图代替真实页面操作。必须启动真实 Electron 并覆盖：

- 个人购买、支付成功、权益即时生效、创建超额环境；
- 组织所有者购买/续费，普通管理员和成员的无权限状态；
- 对公订单等待确认、财务开通、手动延期；
- 支付取消、失败、二维码过期、重复点击、断网和结果未知；
- 发票申请、校验失败、驳回和重新提交；
- 到期提醒、宽限、受限、续费恢复；
- 离线启动、服务不可用、缓存过期；
- 退款后的权益变化；
- 空订单、空发票、加载骨架/状态、错误重试；
- 危险操作二次确认、键盘操作和焦点恢复。

逐张保存并检查关键状态截图，确认无溢出、遮挡、错位、对比度不足和不一致样式。真实支付生产验证应使用隐藏测试 SKU 和小额订单，完成后按财务流程退款；测试密钥、商户证书和真实用户信息不得提交仓库。

### 4.3 监控与告警

至少记录并告警：

- 支付成功率、回调失败率和回调延迟；
- `paid` 但未 `fulfilled` 的订单；
- 平台成功但本地查不到的订单；
- 对账差异和退款失败；
- 权益版本异常、签名失败和缓存大面积过期；
- 配额服务错误和超额拦截量；
- 到期未续费、宽限和恢复情况。

日志只记录订单号、交易号、账户 ID 和错误码；邮箱、姓名、税号、手机号等个人信息需脱敏。

## 5 经营指标与后续决策

首版关注：

- 套餐页访问 → 创建订单 → 支付成功 → 权益生效的转化；
- 各渠道支付成功率和异常恢复率；
- 新付费用户数、续费率、到期召回率；
- 配额拦截到升级的转化率；
- 退款率、对账差异数、人工开通耗时；
- 每个付费账号的支持成本和基础设施成本。

上线前仍需创始人确认：

1. 签约主体及可用支付产品；
2. 最终套餐额度和价格；
3. 环境额度是账号总额度还是按设备额度；
4. 到期后允许启动多少环境、数据保留多久；
5. 是否转售代理/IP；若否，首版不做流量计费；
6. 企业发票类型和“先票后款”由谁负责；
7. 退款规则及已开票订单的处理方式。

这些决策确定后，下一步应先实现 Core 类型、错误码、IPC 契约和数据库 migration，再进入支付与页面开发。
