# Go 服务端迁移说明

更新日期：2026-12-01

## 结论

`apps/server` 已从 TypeScript / Node.js / Fastify 迁移到 Go。当前只保留 Go 服务端，不并行维护两套业务实现。桌面端仍使用 Electron、React 和 TypeScript；Node.js 与 pnpm 仍用于桌面端构建和仓库测试，不代表服务端还依赖 Node.js。

## 运行结构

```text
apps/server/
  cmd/shadowedge-server/     进程入口、HTTP 服务与优雅退出
  internal/api/             API 数据结构与统一错误载荷
  internal/auth/            注册、登录、邮箱挑战、会话与令牌轮换
  internal/config/          .env 与运行配置
  internal/httpapi/         路由、JWT、CORS、限流与参数校验
  internal/mail/            SMTP / SMTPS 邮件发送
  internal/security/        scrypt、随机令牌与摘要
  internal/store/           MySQL 连接、事务与数据库迁移
  internal/sync/            绑定、设备密钥、密钥保险箱、快照与增量同步
```

数据库沿用已有 MySQL 表和 `schema_migrations`，不会新建另一套数据库，也不会清空历史账号或同步数据。

## 保持兼容的行为

- `/healthz`、`/v1/auth/*`、`/v1/personal-sync/*` 路径及 JSON 字段不变。
- 密码继续使用 Node.js 兼容的 scrypt 参数和编码格式。
- Access Token 使用 HS256，保留 `sub`、`sid`、`workspaceId`、`deviceId` claims；有效期 15 分钟。
- Refresh Token 有效期 30 天，每次刷新轮换；检测旧令牌重用时撤销整段会话。
- 每个受保护请求都检查数据库中的会话是否仍有效。
- 同步保留幂等键、manifest/payload SHA-256、资源 revision、`changeSeq`、快照一小时过期、`limit+1` 分页和冲突错误语义。
- 同时支持旧版 recovery 恢复密钥模式和账号托管模式；托管工作区 DEK 使用独立 KEK 信封加密后落库，不明文保存。
- `SYNC_MASTER_KEY` 可配置 64 位十六进制主密钥；为兼容现有部署，留空时通过独立 HKDF 上下文从 JWT_SECRET 派生。
- 初始快照资源 revision 必须为 1；提交时按 `resource_type, resource_id` 排序分配序号。
- 未获得 wrapped WorkspaceKey 的设备仍返回 `E_SYNC_KEY_REQUIRED`。
- `.env`、MySQL、SMTP、CORS、全局及分路由限流、macOS launchd 部署行为保留。

## 构建与测试

Go 版本要求为 1.25+；本机已验证 Go 1.27.4。若终端尚未把 Go 加入 PATH，可直接使用 `/usr/local/go/bin/go`。

```bash
cd apps/server
go test ./...
go vet ./...
go build -trimpath -o dist/shadowedge-server ./cmd/shadowedge-server
```

仓库根目录也提供：

```bash
pnpm build:server
pnpm test:server
pnpm test:all
```

兼容测试包含 Node scrypt 固定向量、旧 JWT 固定令牌、payload/manifest 固定摘要和 MySQL DSN 转换。`scripts/smoke-personal-sync.mjs` 只作为验收客户端使用 Node.js，直接读取 `.env` 和 MySQL，不再引用旧服务端构建产物。

## 部署

```bash
./apps/server/start.sh install
./apps/server/start.sh deploy
./apps/server/start.sh status
./apps/server/start.sh logs
./apps/server/start.sh stop
```

部署脚本构建并直接运行 `apps/server/dist/shadowedge-server`，不再通过 `node dist/index.js` 启动。公网仍应通过 HTTPS 反向代理暴露服务。

## 本次验收

- Go 单元测试、`go vet` 和二进制构建通过。
- 本机 launchd 已成功启动 Go 服务，健康检查通过。
- 真实 MySQL 的 recovery 与 account 两种模式 smoke 均通过：注册、登录、设备密钥注册、绑定、加密快照、提交、拉取、刷新令牌轮换及重用撤销。
- smoke 额外检查密文字段不包含测试明文、托管密钥字段不包含工作区密钥明文，结果均为 0 条泄漏。
- SMTP 代码支持 `smtp://` STARTTLS 与 `smtps://` 直连 TLS；实际投递仍取决于部署环境的 SMTP 凭据与网络。
