# 管理员与运维说明

本文档记录 ShadowEdge 管理员和运维人员使用的离线检查工具。当前仓库没有独立的 Admin Web 工程或后台页面；组织内的 `admin` 角色说明属于权限设计，不等同于平台管理后台。

## 代理稳定性与测速

`scripts/proxy-stability/monitor.py` 用于验证以下链路：

```text
运行脚本的机器 → 本地一级代理 → 目标 HTTP/SOCKS5 代理 → Cloudflare
```

脚本不会读取或修改 ShadowEdge 的环境、代理节点、SQLite 数据和系统代理设置。它适合在配置新的静态代理、排查链式代理故障或比较不同本地前置线路时使用。

### 配置

最低配置：

```bash
export UPSTREAM_HOST='代理入口主机或 IP'
export UPSTREAM_PORT='20002'
export UPSTREAM_PROTOCOL='http'   # 或 socks5
export UPSTREAM_AUTH='用户名|密码'
pnpm proxy:stability:check
```

`UPSTREAM_AUTH` 也接受 `用户名:密码`。如果服务商使用 IP 白名单而不需要账号密码，不要设置 `UPSTREAM_AUTH`，并在命令中增加 `--no-upstream-auth`。

本地一级代理默认通过 macOS 系统代理自动发现，也可以显式指定：

```bash
export LOCAL_PROXY='http://127.0.0.1:7897'
# 或 export LOCAL_PROXY='socks5://127.0.0.1:7897'
```

如需保存非敏感的本机配置，可复制示例文件：

```bash
mkdir -p data/proxy-stability
cp scripts/proxy-stability/.env.example data/proxy-stability/proxy-monitor.env
chmod 600 data/proxy-stability/proxy-monitor.env
```

`data/` 已被 Git 忽略。真实密码优先通过当前 shell 的 `UPSTREAM_AUTH` 注入；不要把密码写入 `.env.example`、README、工单、聊天报告或任何会提交的文件。

### 运行

```bash
# 单次预检
pnpm proxy:stability:check

# 默认一小时
pnpm proxy:stability

# 10 分钟；每 10 秒探测，每 2 分钟测速
pnpm proxy:stability --duration 600 --interval 10 --speed-interval 120

# 单次健康检查和一次 1 MB 测速
pnpm proxy:stability --duration 0 --speed-now
```

默认策略：

| 项目 | 默认值 |
| --- | --- |
| 总时长 | 3600 秒 |
| 健康检查 | 每 20 秒 |
| 下载测速 | 每 300 秒 |
| 每次下载 | 约 1,000,000 字节 |
| 单次操作超时 | 15 秒 |
| 结果目录 | `data/proxy-stability/<时间>/` |

每次运行生成：

- `run.json`：链路、间隔和超时等配置，不包含代理密码；
- `samples.jsonl`：每次探测的阶段耗时、错误分类、出口 IP 和测速数据；
- `summary.json`：成功率、连续失败、延迟分位数、测速分位数和出口 IP 分布；
- `report.md`：可直接分享的中文报告。

### 认证与准入排查

默认先执行三次预检。预检失败会退出，不启动一小时正式测试，以免把确定性的认证错误统计成“线路不稳定”。只有明确需要记录故障持续过程时才使用：

```bash
pnpm proxy:stability --force
```

常见错误：

| 错误/状态 | 优先检查 |
| --- | --- |
| `407 Proxy Authentication Required` | 是否配置账号密码，或目标是否要求 IP 白名单 |
| `414 Proxy Authentication Failed` | 用户名密码是否正确、套餐是否有效、流量是否耗尽 |
| `upstream_auth_or_whitelist` | 账号状态、认证格式、出口 IP 白名单 |
| `upstream_closed_before_response` | 目标是否允许当前本地一级代理的出口 IP、协议是否正确、服务商是否限制来源地区 |
| `local_*` | 本地一级代理是否运行、端口是否正确、是否允许 CONNECT |
| `tls_error` / `http_status_*` | 目标站点或链路中间设备是否拦截；可更换测试 URL 交叉验证 |

若服务商要求白名单，需要同时确认本机直连出口和本地一级代理出口。节点出口会变化时，应使用固定出口或账号密码认证，否则预检可能在切换节点后失败。

### 结果口径

- 健康检查成功率是完整 HTTPS 请求成功率，不是 ICMP ping 丢包率。
- 总耗时包含两级代理建连、认证、TLS 和 HTTP 响应；脚本另记录各阶段耗时。
- 下载速度是响应体阶段的应用层吞吐，受本地一级代理、目标代理、测试站点和运营商共同影响。
- 出口 IP 与代理入口 IP 不同属于正常现象；若出口 IP 多次变化，说明服务商可能使用动态出口。
- 测试结果用于运维诊断，不构成代理服务商的 SLA 承诺。
