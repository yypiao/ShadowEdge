# ShadowEdge Desktop (`apps/desktop`) — 极薄外壳架构说明

> **重要边界（致所有开发者与 AI Agent）**
>
> `apps/desktop` 已定位为 **极薄单窗口外壳 + 本机浏览器引擎（LocalBridge）**。
>
> - **默认启动入口**：直接加载统一云端首页 `https://b.lankun.xyz/`（可通过 `SHADOWEDGE_CONSOLE_URL` 覆盖；仅本地排查旧内置页时设置 `SHADOWEDGE_USE_BUNDLED_UI=1`）。
> - **禁止继续在 `apps/desktop/src/renderer` 编写业务管理功能**（登录注册、工作区/团队成员、权益套餐、算力计费、用户反馈、设备/代理管理新页面等）。
> - **正确归属**：
>   - 统一工作台外壳、客户管理与指纹浏览器 Web 控制台（`/browser/*`）：`lankun/apps/lankun/web`（`https://b.lankun.xyz/`，原 `ShadowEdge/apps/web` 已废弃移除）
>   - 统一身份、团队、权益、算力、运营后台：`eco-platform`
>   - 本机内核、指纹、代理链、LocalBridge IPC：`ShadowEdge/apps/desktop/src/main`、`ShadowEdge/apps/daemon` 与 `ShadowEdge/packages/*`
