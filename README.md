# JueJie

JueJie 是反检测指纹浏览器与跨境电商多账号运营平台。对标紫鸟浏览器（ZiNiao），在内核级隔离、指纹一致性、团队协作与自动化能力上做超越。

## 为什么做

紫鸟的核心价值是「一台电脑管理数百个店铺账号且不被平台关联封号」。它的短板集中在：

| 维度       | 紫鸟现状                                    | JueJie 目标                                                 |
| ---------- | ------------------------------------------- | ----------------------------------------------------------- |
| 指纹方案   | JS 层 hook 为主，部分维度可被 CDP 探针识破  | Chromium C++ 层补丁，`navigator.webdriver` 等痕迹从源码消除 |
| 指纹一致性 | UA / Client Hints / 时区 / 语言偶有互相矛盾 | 单一 seed 确定性生成 + 启动前一致性审计闸门                 |
| 代理能力   | 单跳为主                                    | 链式代理、出口地理与时区自动对齐、IP 质量风控               |
| 自动化     | 内置 RPA 功能有限，扩展性弱                 | 图形化 DSL + CDP 开放端口 + OpenAPI SDK，可接 Playwright    |
| 协作安全   | 账号密码托管，权限粒度粗                    | 密码永不落到操作员手上，RBAC + 资源级 ACL + 哈希链审计      |
| 跨平台     | Windows 为主                                | Windows / macOS / Linux 同等支持                            |

## 架构总览

```
apps/
  desktop/       Electron 桌面客户端（主进程编排 + React 渲染层）
  server/        Go 账号与端到端加密个人同步后端
packages/
  core/          领域模型、IPC 契约、错误模型 —— 唯一事实来源
  fingerprint/   指纹画像确定性生成与一致性审计
  proxy/         代理池、健康探测、地理一致性
  kernel/        浏览器内核适配层（启动、隔离、CDP）
  rpa/           工作流 DSL 与执行引擎
  sync/          环境数据信封加密同步
  crypto/        信封加密与凭据保险箱
  sdk/           SDK 包（真实 OpenAPI 契约发布前不导出客户端）
```

数据流：渲染层只能经 preload 白名单调用 `IpcApi` → 主进程 handlers 做鉴权与编排 → 各 package 执行领域逻辑 → 内核层启动隔离浏览器实例。

详见 `docs/ARCHITECTURE.md`。

## 主代理优先的资源分流与故障恢复

TikTok 等场景默认全部使用主代理。只有已确认需要备用能力的资源主机，或主链路发生真实网络故障时，才使用备用代理；不做主备竞速、随机选路或负载均衡。

### 环境级主备前置代理

前置代理属于**环境链路**，不属于代理节点。代理库只保存节点的协议、地址和凭据；新建或编辑环境时，可直接在代理选择器中填写 IP / 主机、端口和账密，保存后会自动加入加密代理库并选中。主代理、备用代理下方分别提供可排序的前置链：

```text
主链路：入口前置 → 中间前置（可选）→ 靠近出口的前一跳 → 主代理 → 目标网站
备链路：备用入口前置 → 中间前置（可选）→ 靠近出口的前一跳 → 备用代理 → 目标网站
```

- 每条主/备链最多 8 个节点（含出口）；前置按“流量入口 → 出口前一跳”的顺序连接，可在页面中上移、下移、移除或继续添加。
- 同一个出口节点可被多个环境复用，并在不同环境搭配不同前置；主、备前置也可以不同。
- 批量编辑为避免误覆盖，仍一次设置一个前置；选择后会替换该环境已有的完整前置链，“保持不变”则保留原链。
- 新建环境（含批量创建）默认使用“宿主机直连主线路 + 本地代理备用线路”：`DEFAULT_PROFILE_PROXY_ID` 为 `DIRECT_PROXY_ID`，直连在 `BrowserProfile.proxyId` 中仍持久化为空；直连失败时才经 `LOCAL_BACKUP_PROXY_ID` 自动发现本机 HTTP/SOCKS 系统代理。显式传 `backupProxyId: ''` 可创建纯直连环境；已有环境不会被迁移。直连与自定义主代理都可以保留备用线路。
- 普通主代理、普通备用代理及内置本地备用均支持前置。显式前置链使用真实的 HTTP CONNECT / SOCKS5 逐跳隧道；未配置前置时才使用“出口直连优先、系统自动本地链路旁路兜底”。
- `BrowserProfile.proxyUpstreamIds` / `backupProxyUpstreamIds` 是完整顺序来源；旧 `proxyUpstreamId` / `backupProxyUpstreamId` 继续保存链中最靠近出口的一项，供旧调用方读取。`ProxyCredential.upstreamId` 已废弃，只用于迁移旧数据，`proxy:upsert` 会拒绝新的节点级前置。
- 启动、主备健康检查、手动切回和后台恢复探测都使用对应环境的完整前置链。健康缓存按“出口 ID + 全部前置 ID”隔离；修改链中任一节点会失效所有包含它的缓存。
- 主备出口及其前置都包含在加密环境备份和个人配置同步中。导入旧备份时，会把节点上的历史前置转换到环境字段；删除仍被任一环境用作主、备或前置的节点会被拒绝。
- SQLite migration 17 会把旧主、备节点的 `proxies.upstream_id` 分别复制到引用它们的环境，然后清空旧节点绑定。运行中的环境仍在原会话链路工作，修改后的配置在下次启动生效。
- SQLite migration 29 新增 `proxy_upstream_ids` / `backup_proxy_upstream_ids` JSON 数组；旧记录读取时自动视为单节点链，不需要重写历史画像或登录态。

### 三类路由状态

| 类型 | 用途 | 是否持久化 | 恢复方式 |
| --- | --- | --- | --- |
| `fixed-resource` | 已确认只能经备用访问的协议 + 主机名 + 端口 | 保存到 SQLite，并随加密环境备份迁移 | 不自动切回；只能由用户删除规则 |
| `temporary-host` | 单个资源主机的临时连接/传流故障 | 仅当前进程内存 | 冷却后半开，连续三次主链路成功后清除 |
| `temporary-profile` | 主代理本身或全局网络故障 | 仅当前进程内存，整个环境只有一条 | 后台实时检查，连续三次恢复后清除全部临时状态 |

固定规则和临时故障严格分离。手动“切回主代理”、全局自动恢复、环境重启和加密备份都不会把临时故障误保存成固定资源规则，也不会删除用户已确认的固定规则。

### 单资源故障与固定规则

1. 普通连接先尝试主代理；主代理建连失败时可以由备用接管当前新连接。Chromium 已确认的传流失败只影响后续新连接；仅顶层无正文 GET 导航允许安全恢复一次，POST、子资源和 iframe 不重放。
2. 临时主机备用冷却 **2 秒**，随后新连接重新尝试主代理；连续三次成功后删除临时记录，中途失败重新计数。主备均失败同样只是临时状态，不永久封锁目标。
3. 当前版本不自动学习固定备用规则；旧版 `source=learned` 记录继续兼容。
4. 用户可以在环境代理面板输入主机名手动添加固定备用规则，手动规则为 `source=manual`。

HTTPS 中继只能看到 CONNECT 的协议、主机名和端口，看不到 URL 路径，因此固定资源规则按可注册域名和端口匹配，不按文件路径匹配，也不解密 HTTPS。面板新增规则默认使用 HTTPS 443；添加规则时应明确其覆盖同域名的子域名。

### 主代理全局故障熔断

满足以下任一条件时进入 `temporary-profile`：

- 主代理认证失败立即进入环境级备用；主代理 TCP 连接失败只先兜底当前主机，随后实时完整链路检查也失败才扩大为环境级备用。没有实时检查能力的测试/嵌入场景使用 **10 秒内连续 3 次**连接失败作为确认阈值；
- **10 秒内至少 3 个无关主机**主链路失败，并且随后的主代理完整链路实时检查也失败；
- 自动学习前的实时健康检查发现主代理全局不可用，立即否决该学习样本并进入全局临时状态。

进入全局临时备用时会：

- 只有完整链路实时检查也失败才合并成整个环境备用；没有实时检查能力时保持主机级隔离；
- 不再自动学习或持久化固定备用规则，只有用户明确添加的手动规则才会固定使用备用；
- 保留所有 `fixed-resource`，这些主机仍按固定规则使用备用；
- 不自动直连，不循环刷新页面，不重放 POST、上传正文或子资源；安全 GET 导航最多恢复一次。

### 自动恢复与操作方式

- 临时备用按**可注册域名（一级 + 二级域名）和端口**隔离，同一域名的子域名共享状态，不同端口互不影响；**2 秒**后下一条新连接优先重试主代理，连续三次成功才切回。已有连接不重放，环境卡片显示临时备用域名与下次重试时间。
- 恢复只影响后续新连接，既有 socket 自然结束。固定资源规则不参与主代理恢复探测，避免长期产生无意义检查。
- 环境代理面板可查看固定/临时状态和恢复次数进度，新增或删除固定规则，检查完整链路、切回主代理或检查并重启。
- 固定资源规则保存在 migration 15 的 `profile_proxy_resource_routes` 表中，并包含在加密环境备份中；临时路由和学习中的候选不落盘。
- 没有配置备用代理或关闭主备功能时，不启用固定资源分流。完整设计记录见 `docs/PROXY_AUTO_FAILOVER.md`。

相关 IPC 契约统一定义在 `packages/core/src/ipc.ts`：`profile:listProxyResourceRoutes`、`profile:upsertProxyResourceRoute`、`profile:deleteProxyResourceRoute`，运行状态继续通过 `profile:getProxyStatus` 和 `proxy:routeChanged` 获取。

### 代理稳定性诊断脚本

仓库提供独立的代理稳定性与下载测速脚本，用于排查“本地一级代理 → 目标代理 → 目标网站”的完整链路。它只依赖 Python 3 标准库，不参与客户端运行，也不会修改 ShadowEdge 的代理配置。

```bash
# 先做一次预检；未通过时不会启动长时间测试
pnpm proxy:stability:check

# 默认运行 1 小时：每 20 秒健康检查，每 5 分钟下载约 1 MB
pnpm proxy:stability
```

目标地址和认证通过 `UPSTREAM_HOST`、`UPSTREAM_PORT`、`UPSTREAM_PROTOCOL`、`UPSTREAM_AUTH` 配置。可以把 `scripts/proxy-stability/.env.example` 复制到已被 Git 忽略的 `data/proxy-stability/proxy-monitor.env` 后修改；真实代理密码优先通过环境变量注入，不要提交到仓库。

报告默认写入 `data/proxy-stability/<时间>/`，包含逐次明细 `samples.jsonl`、汇总 `summary.json` 和中文报告 `report.md`。若预检返回 `407`、`414`、`upstream_auth_or_whitelist` 或目标代理直接断开，应先核对账号状态、协议和出口 IP 白名单，不要把它误判为普通网络丢包。完整参数和管理员排查流程见 `docs/ADMIN.md`。

## 账号与个人配置云同步

### 可选：自建服务器安装与部署

**普通客户端机器不需要执行本节，也不需要启动 Go 服务。** 桌面端默认连接共用的账号服务；只有需要自行部署共用服务器时，才在服务器上执行以下步骤。Ubuntu/Debian 与 macOS 均可使用 `apps/server/start.sh`。首次安装：

```bash
chmod +x apps/server/start.sh
./apps/server/start.sh install
```

安装完成后编辑 `.env`，填写真实的 MySQL `DATABASE_URL`。需要邮箱验证或找回密码时，再配置 `SMTP_URL` 和 `MAIL_FROM`。MySQL 8 数据库需要提前准备好，首次启动会自动建表和迁移。

```bash
./apps/server/start.sh          # 构建、部署并启动，默认端口 8787
./apps/server/start.sh status   # 查看运行状态
./apps/server/start.sh logs     # 查看实时日志
./apps/server/start.sh stop     # 停止服务
```

macOS 使用 `launchd` 在用户登录后自动启动，并在服务异常退出时自动恢复；其他环境通过 `nohup` 保持运行，重启后需要重新执行 `./apps/server/start.sh`。PID 和日志保存在已忽略的 `data/server/`。公网部署应在服务前增加 HTTPS 反向代理，不要直接暴露明文 HTTP。

1. 在仓库根目录 `.env` 配置 MySQL `DATABASE_URL` 和至少 32 位随机 `JWT_SECRET`；需要邮件验证/找回密码时再配置 `SMTP_URL`。生产环境建议另配 64 位十六进制 `SYNC_MASTER_KEY`，未配置时由 JWT 密钥独立派生。
2. 在服务器执行 `./apps/server/start.sh`（开发模式也可用 `pnpm dev:server`），首次启动会自动执行 MySQL migration。
3. 桌面端默认连接官方账号服务，在“设置 → 账号与云同步”直接注册或登录，无需填写主机地址。自建服务由部署方在首次启动桌面端前通过 `SHADOWEDGE_SERVER_URL` 指定，例如 `http://192.168.50.83:8787`，不要在新电脑上使用服务端自己的 `127.0.0.1`。HTTP 仅用于可信局域网；普通设置页不展示服务主机地址，已保存自定义主机的设备继续沿用原配置。
4. 登录后自动进入账号主工作空间并执行首次全量同步，不需要绑定本地工作区或输入恢复密钥；配置保存后约 1 秒在后台增量上传，失败自动退避重试，每小时再执行一次全量对账，也可点击“立即同步”。
5. 本地与云端同时修改同一资源时才保留冲突。旧版端到端加密工作区仍可在“旧版加密工作区与灾难恢复”中使用恢复密钥，普通账号主流程不展示该步骤。

本地 SQLite 是离线缓存和基础功能读取源。服务器不可用时，环境、代理、账密填充和 RPA 继续使用本地数据；连接恢复后自动续传。账号模式由服务端托管工作区密钥，配置正文仍以信封密文落库，但不是端到端加密。历史设计见 `docs/PERSONAL_CONFIG_SYNC_PLAN.md`。

## 快速开始

```bash
pnpm install
pnpm build          # 构建所有 packages
pnpm dev:desktop    # 开发模式启动桌面客户端
# pnpm dev:server   # 仅开发/自建 Go 服务端时需要，普通客户端无需执行
pnpm typecheck      # 全量类型检查
pnpm update-ua-catalog  # 更新 Chrome stable UA/UA-CH 素材快照
pnpm probe -- --seed demo --proxy os1 --label manual  # 手动跑全量探针
```

Apple Silicon Mac 如需使用定制内核但不想重新编译 Chromium，可从
[代理锁定版内核 Release](https://github.com/yypiao/ShadowEdge/releases/tag/kernel-156.0.8078.91-proxy-lock-r1-macos-arm64)
下载预编译包，解压后设置 `SHADOWEDGE_KERNEL_EXECUTABLE` 即可；具体校验和启动步骤见
`docs/KERNEL_BUILD.md` 的“其他 Mac 免编译使用”。内核应用和 ZIP 不提交普通 Git 仓库。

### RustFS 公网开放待办

当前内核发布存储只建议通过内网或 Tailscale 访问，**不要直接把 RustFS S3 API 或管理控制台端口映射到公网**。
市场分发前需完成：

- [ ] 更换为 `shadowedge-kernel` 专用密钥，上传与下载/签名权限分离，禁止访问 `lankun-*` 等其他桶。
- [ ] 保持桶私有，关闭公开 ListBuckets/ListObjects、匿名写入和过宽 CORS。
- [ ] 管理控制台、上传和桶管理仅允许 localhost、内网或 Tailscale；公网不暴露管理面。
- [ ] 通过 HTTPS 反向代理或 CDN 只开放 `shadowedge-kernel/releases/` 的 `GET/HEAD`，拒绝 `PUT`、`DELETE`、`POST` 和桶列表请求。
- [ ] 配置限流、异常流量告警、访问审计和日志脱敏，避免记录完整的 S3 预签名 URL 参数。
- [ ] 为市场用户接入公网 HTTPS 下载入口或 CDN，避免由 Mac mini 家庭宽带直接承担大量下载流量。
- [ ] 完成备份、磁盘容量监控、RustFS 版本更新和源站访问控制。

发布与签名流程见 `docs/KERNEL_BUILD.md`，完整方案和当前验收状态见 `docs/KERNEL_UPDATE_DESIGN.md`。

夜间探针回归见 `.github/workflows/probe-nightly.yml`；UA 素材目录的版本化规则见
`packages/fingerprint/catalog/README.md`。

### macOS Keychain / Safe Storage 启动注意事项

> **不要把 `--use-mock-keychain` 当成无用的测试参数删除，也不要在未做兼容迁移时切换 Chromium 的 OSCrypt 密钥后端。**

JueJie 的 Chromium 业务启动当前经由 Patchright / ChromiumCdp，`patchright-core` 的默认启动参数包含 `--use-mock-keychain`。这与紫鸟的处理方式一致：绕过 macOS Keychain 对 “Chromium Safe Storage” 的访问授权，避免内核更新或 ad-hoc 重签名后反复要求输入登录密码。手工直接启动 Chromium 做 CDP / 内核冒烟时也必须显式带上该参数，否则仍可能弹窗；`scripts/verify-kernel.sh` 已补上。升级或替换 Patchright 后必须复核这一默认行为；如果默认参数不再包含它，应在 `packages/kernel/src/drivers/patchright.ts` 的 `buildLaunchConfig()` 中显式补齐并添加测试。

同一个 `user-data-dir` 中的 Chromium Cookies、Login Data 与 OSCrypt 密钥后端绑定。在 mock keychain 和系统 Keychain 之间切换、修改 Safe Storage 的服务名或账号名、删除相关密钥，都可能导致已有的 `v10` 加密数据无法解密，进而使店铺环境掉登录。不要为了消除弹窗删除 “Chromium Safe Storage” 钥匙串项；先检查对应 Chromium 进程是否漏传了 `--use-mock-keychain`。

安全边界：mock keychain 使用公开的固定密码，作用是避免系统 Keychain 授权打扰，**不等于强离线加密**，也不能替代 `@shadowedge/crypto`。JueJie 自己保存的代理密码、账号凭据等仍必须按 `AGENTS.md` 做信封加密和日志脱敏。若未来改为由 JueJie 本地 KEK 派生每机随机的 OSCrypt 密钥，必须先设计存量 Cookies / Login Data 的兼容与迁移方案，并通过真实环境升级验证，不能直接切换。

## 手动重启 JueJie 客户端

根目录的 `./start.sh` 默认调用 `./restart.sh`：先构建当前代码，再关闭当前工作区旧的 Electron 及其管理的 Chromium，最后后台启动桌面客户端。它只启动客户端，不会自动打开某个环境；在环境列表中点击“启动”即可。

```bash
./start.sh                 # 构建、关闭旧实例并重启
./start.sh --no-build      # 跳过构建，直接重启
./start.sh --foreground    # 前台运行，便于直接查看输出
```

运行日志保存在 `data/logs/electron.log`，后台进程 PID 保存在 `data/desktop/electron.pid`。根目录 `./start.sh` 只启动桌面客户端，不会启动 Go 服务；Go 服务端脚本位于 `./apps/server/start.sh`，仅供自建共用服务器时使用。

## 文档

- `docs/ARCHITECTURE.md` — 分层架构、模块边界、数据流
- `docs/ROADMAP.md` — 分阶段交付计划
- `docs/USER_MANAGEMENT_PLAN.md` — 用户注册、配置绑定、组织权限与协作分阶段计划
- `docs/ADMIN.md` — 管理员/运维说明，包括代理稳定性诊断脚本的使用与认证排查
- `docs/PERSONAL_CONFIG_SYNC_PLAN.md` — 个人配置加密云同步、离线队列与跨设备恢复设计
- `docs/ANTI_DETECTION.md` — 反检测技术方案与验证矩阵
- `docs/KERNEL_PATCH_PLAN.md` — Chromium 内核补丁与构建流水线
- `docs/SECURITY.md` — 威胁模型与安全基线
- `AGENTS.md` — AI 协作开发规范（改代码前必读）

## 合规声明

JueJie 面向合法的多账号运营场景（跨境电商店铺矩阵、广告投放、QA 测试、隐私保护）。禁止用于欺诈、绕过法律限制或侵害第三方权益的行为。

## 一键构建并打开最新浏览器

在当前工作区执行：

```bash
pnpm open:latest
```

脚本会先构建当前本地最新代码，关闭上一次由该脚本启动的实例，再启动桌面客户端并默认打开“英国 POP”环境。它不会执行 `git pull`，因此不会覆盖本地未提交修改。需要打开其他环境时，将环境名称作为第一个参数：

```bash
pnpm open:latest "环境名称"
```

启动日志保存在系统临时目录的 `shadowedge-open-latest-<uid>/latest.log`。脚本使用环境当前配置的内核与代理，不会自动下载或切换 Chromium 内核版本。
