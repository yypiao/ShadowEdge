# Chromium 内核构建手册（T11）

## 0. 其他 Mac 免编译使用（推荐）

定制 Chromium 体积很大，**不要把 `Chromium.app` 或 ZIP 提交到普通 Git 仓库**。源码仓库只保存
版本锁定和补丁；可直接运行的内核作为 GitHub Release 附件分发。其他 Apple Silicon Mac 按下面步骤
使用预编译包，无需执行 `fetch` / `gclient sync` / Chromium 编译。

本次代理锁定版本：

- Release：`kernel-156.0.8078.91-proxy-lock-r1-macos-arm64`
- 附件：`shadowedge-kernel_156.0.8078.91-proxy-lock-r1_macos_arm64.zip`
- 下载页：<https://github.com/yypiao/ShadowEdge/releases/tag/kernel-156.0.8078.91-proxy-lock-r1-macos-arm64>
- 适用范围：macOS 13+ / arm64（Apple Silicon）、ShadowEdge 当前 `156.0.8078.91` 补丁系列；Intel Mac 不可用。
- ZIP 大小：189,158,842 bytes
- SHA-256：`5e1eebea6bd558d4c36194e7b53e2d2459b07881f474977df956199eb3ab9da9`
- 验收：ZIP 完整性与解压后 `--version` 通过；真实 Electron 代理锁定和百度搜索页面通过。

请使用本次 `proxy-lock-r1` 包；此前不带 `proxy-lock-r1` 的旧包不含 0017，不能作为代理锁定版本分发。

```bash
mkdir -p "$HOME/ShadowEdge-kernel"
cd "$HOME/ShadowEdge-kernel"

curl -fLO "https://github.com/yypiao/ShadowEdge/releases/download/kernel-156.0.8078.91-proxy-lock-r1-macos-arm64/shadowedge-kernel_156.0.8078.91-proxy-lock-r1_macos_arm64.zip"
shasum -a 256 "shadowedge-kernel_156.0.8078.91-proxy-lock-r1_macos_arm64.zip"
ditto -x -k "shadowedge-kernel_156.0.8078.91-proxy-lock-r1_macos_arm64.zip" .

# 仅在核对 Release 页面的 SHA-256、并确认下载来源后执行。
xattr -dr com.apple.quarantine "$PWD/Chromium.app"

export SHADOWEDGE_KERNEL_EXECUTABLE="$PWD/Chromium.app/Contents/MacOS/Chromium"
cd /path/to/ShadowEdge
pnpm install
pnpm build
pnpm dev:desktop
```

`SHADOWEDGE_KERNEL_EXECUTABLE` 必须指向实际的 `Chromium` 可执行文件，而不是 `.app` 目录。
环境变量要在桌面应用启动前设置；已经运行的桌面端需要完全退出后重新启动。JS/TypeScript 代码仍按
仓库正常执行 `pnpm build`，但不需要重新编译 Chromium。

该 ZIP 是供开发和内部测试直接运行的产物，**不是**设置页“离线安装与版本回滚”所需的 Ed25519
签名安装包。需要通过设置页分发、校验和回滚时，仍使用本文后半部分的 `package-kernel.mjs` 生成
签名包；两种包不要混用。

## 1. 构建机要求

| 资源 | 要求 | 说明 |
| --- | --- | --- |
| 磁盘 | ≥200GB 空闲 | 源码（--no-history）~40GB + dev 构建目录 ~80GB + 工具链 |
| 内存 | 16GB 可（仅 dev） | release 静态链接峰值 16GB+，见 §4 |
| 系统 | macOS arm64 + **完整 Xcode** | CLT 不够：`chrome` target 需要 actool/ibtool |
| 网络 | 可访问 *.googlesource.com / *.googleapis.com | 本机走 `http://127.0.0.1:7897` 代理 |

## 2. 工作区：外置盘 sparsebundle（本机实际方案）

外置盘是 ExFAT 且存有 449GB 数据，不能重分区；sparsebundle 在 ExFAT 上
虚拟出 APFS，对本机数据零风险，且按需增长不占满额度。

```bash
# 已创建：/Volumes/UNIS PN C1 /ChromiumBuild.sparsebundle（上限 430GB，band 1GB）
# 每次重启后重新挂载：
hdiutil attach "/Volumes/UNIS PN C1 /ChromiumBuild.sparsebundle" \
  -mountpoint /Volumes/ChromiumBuild -nobrowse
```

注意卷名尾部有一个空格（`UNIS PN C1 `），路径必须带引号。

## 3. 首次构建

### 上游 Stable 检查与 rebase 任务

```bash
# 获取官方 Stable、校验锁定文件与补丁连续性，并生成机器可读报告
pnpm chromium:upstream

# 发布前要求锁定版本等于当前 Stable；有更新或上游异常时非零退出
pnpm chromium:upstream --require-current
```

默认报告写入 `chromium-build/reports/upstream-check.json`（不提交生成物）。发现新版时会生成
包含补丁顺序、干净工作树 rebase、catalog 新快照和完整探针步骤的 P0 人工任务；构建目录不可用会
明确记录 `runner.available=false`，不会伪装成 rebase 或构建已完成。补丁冲突必须人工三方合并并
重新导出，不允许脚本强行套用。

上游需要升级时，执行独立 worktree rebase：

```bash
# --target 可省略，省略时使用官方当前 Stable
pnpm chromium:rebase --target 158.0.8127.91
```

工具默认从 `$CHROMIUM_ROOT/src` 获取目标 tag，在 `chromium-build/rebases/<version>/src` 创建
独立工作树。它先对全部补丁执行 `git apply --check`，任一冲突都会生成人工任务并保留现场，
不会部分套用补丁。全部通过后按原顺序写入 worktree，并生成 `patches/chromium/<new-major>`
候选目录；`chromium.version` 仍保持旧版本，必须等真实构建与探针全部通过后人工更新。
报告位于 `chromium-build/reports/rebase-<version>.json`。

```bash
# 代理必须对 git/cipd/gsutil 同时生效
export http_proxy=http://127.0.0.1:7897 https_proxy=http://127.0.0.1:7897
git config --global http.proxy http://127.0.0.1:7897

scripts/build-chromium.sh --mode dev          # 全链路：fetch → 锁 tag → 补丁 → 编译
scripts/verify-kernel.sh --mode dev           # 冒烟
```

增量构建（源码已在）：`scripts/build-chromium.sh --mode dev --skip-fetch`。

两种模式都固定 `proprietary_codecs=true ffmpeg_branding="Chrome"`，用于 TikTok 等后台的
H.264 / HEVC / AAC 视频预览。缺少这两个参数时，开源 Chromium 默认只能可靠播放 VP8/VP9，
上传可能成功但 `<video>` 返回 `MEDIA_ERR_SRC_NOT_SUPPORTED`。重建后必须在目标页面同时检查
`video.canPlayType()` 和 `MediaSource.isTypeSupported()`，不能只以本机播放器可播放作为验收。

## 4. 16GB 内存策略

- **dev（日常补丁迭代）**：`is_component_build=true`，巨型静态链接拆成上百个
  ~2GB 的小 dylib 链接；`autoninja -j6`；编译期关掉浏览器等吃内存应用。
- **release（仅 T17 出分发包）**：`is_component_build=false`，`Chromium Framework`
  单链接峰值可能 16GB+；`-j4` + 预留 30GB 磁盘给 swap，过夜跑。
  仍 OOM 再上云端 32GB Mac（GitHub larger runner 14GB 档不够）。

## 5. 耗时预期（M4 / 16GB / USB 外置盘）

| 阶段 | 预期 |
| --- | --- |
| fetch（--no-history，走代理） | 3–6 小时（~35GB 下载） |
| dev 全量编译 | 4–8 小时 |
| dev 增量编译（单补丁迭代） | 5–30 分钟 |
| release 全量编译 | 8–15 小时（过夜） |

本机实测补充：2026-11-04 在 16GB 内存、外置 APFS sparsebundle、`-j4` 下，release 全量构建
实际用时 **3 小时 28 分**并成功。该数据证明当前机器可完成本次构建，不代表所有补丁版本或机器
都具有相同峰值和耗时；后续仍应保留 swap 空间并串行执行重型测试。

## 6. 故障排查

| 症状 | 处理 |
| --- | --- |
| `chromium.googlesource.com` 连不上 | 确认已 export 代理；`git config --global http.proxy` 已设 |
| gclient 卡在 cipd/gsutil | cipd 走 `https_proxy`；确认代理允许 `*.googleapis.com` |
| `xcodebuild` / actool 报错 | 装完整 Xcode；无 sudo 时用 `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` |
| `missing Metal Toolchain`（ANGLE metal shader 编译失败） | Xcode 26+ 的 Metal 工具链是按需组件：`xcodebuild -downloadComponent MetalToolchain`（直连 Apple CDN，勿走代理） |
| gclient sync 报 HTTP 429 | googlesource 限流：`gclient sync -j 4` 降并发并重试，断点续传不丢进度 |
| 链接阶段 OOM / 换页爆炸 | 降 `-j`；dev 模式确认 `is_component_build=true` 生效 |
| sparsebundle 挂载失败 | 确认外置盘已挂载；`hdiutil attach` 报错时先 `hdiutil detach` 残留 |
| 补丁 apply 失败 | 不允许强行打入；按 `patches/chromium/<ver>/README.md` 的 rebase 流程修 |

# 离线签名内核包（T17B）

发布机构妥善保管 Ed25519 私钥；私钥不得放入仓库或随安装包分发。开发机可这样生成测试密钥：

```bash
mkdir -p "$HOME/.shadowedge/release-keys"
chmod 700 "$HOME/.shadowedge/release-keys"
KEY_DIR="$HOME/.shadowedge/release-keys" node -e '
  const fs = require("node:fs");
  const { generateKeyPairSync } = require("node:crypto");
  const pair = generateKeyPairSync("ed25519");
  fs.writeFileSync(`${process.env.KEY_DIR}/kernel-private.pem`,
    pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  fs.writeFileSync(`${process.env.KEY_DIR}/kernel-public.pem`,
    pair.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
'
```

macOS 先用暂存脚本生成独立运行目录。分发只接受 `is_component_build=false` 的 release
产物并复制自包含的 `Chromium.app`。dev component build 的数百个应用外 dylib 即使全部打包，
实测内置盘冷加载仍需约 124 秒，会超过启动授权有效期，因此暂存脚本会在出包前明确拒绝：

```bash
scripts/build-chromium.sh --mode release --skip-fetch --jobs 4
node scripts/stage-kernel.mjs \
  --build-dir /Volumes/ChromiumBuild/chromium/src/out/ShadowEdge \
  --output /path/to/package-root
```

再执行签名打包。打包器会用 `otool` 检查所有 Mach-O 的 `@rpath` 依赖，缺文件时拒绝出包：

```bash
node scripts/package-kernel.mjs \
  --root /path/to/package-root \
  --kernel-version 156.0.8078.73 \
  --private-key "$HOME/.shadowedge/release-keys/kernel-private.pem" \
  --output /path/to/shadowedge-kernel_156.0.8078.73_macos_arm64.zip
```

桌面的“设置 → 浏览器内核 → 离线安装与版本回滚”负责选择 ZIP、安装和回滚；该入口默认收起，仅供技术支持使用。开发启动时必须配置
受信公钥，否则安装和缓存启动会明确拒绝：

```bash
SHADOWEDGE_KERNEL_PUBLIC_KEY_PATH="$HOME/.shadowedge/release-keys/kernel-public.pem" \
  pnpm dev:desktop
```

也可直接用 `SHADOWEDGE_KERNEL_PUBLIC_KEY` 传 PEM 内容。安装和每次激活/启动都会验签并逐文件
计算 SHA-256。设置页的“在线更新”通过 Go 发布服务获取清单，下载后仍复用同一套签名与文件校验。

签名安装目录中的每个环境固定自己的 `kernelVersion`，直接加载 `versions/<version>/payload`，不经过
全局 `current` 软链。全局激活只决定新建环境的默认版本；已有环境必须从环境卡片进入“内核升级”，
先创建验证克隆并完成探针对照，再人工确认迁移。显式配置 `SHADOWEDGE_KERNEL_EXECUTABLE` 或开发
可执行路径时继续使用开发模式，不自动固定安装版本。

## 在线发布与更新

发布服务只保存版本元数据和 HTTPS 下载地址，不中转大文件。ZIP 应先上传到独立的 RustFS 桶、
静态文件目录或 CDN；不要复用 `lankun-uploads` / `lankun-archive` 的商品业务权限。开发包和稳定包
使用不同前缀或桶，正式环境不要把 Mac mini 的 SMB/AFP 共享直接暴露到公网。

服务端在根目录 `.env` 配置：

```bash
# 至少 32 位；留空时管理接口返回“未启用”
KERNEL_PUBLISH_TOKEN=replace-with-a-long-random-token
# 逗号分隔的用户 ID；dev/beta 需要登录且命中白名单，stable 可匿名查询
KERNEL_INTERNAL_USER_IDS=user-id-1,user-id-2

# 可选：独立 S3/RustFS 内核桶；不配置时仍可使用外部 HTTPS/CDN 地址
KERNEL_S3_ENDPOINT=http://your-rustfs:19000
KERNEL_S3_REGION=us-east-1
KERNEL_S3_BUCKET=shadowedge-kernel
KERNEL_S3_ACCESS_KEY=...
KERNEL_S3_SECRET_KEY=...
```

S3 凭证只授予内核桶所需的读写权限，不要复用 `lankun-uploads` / `lankun-archive`
的业务桶。`KERNEL_S3_ENDPOINT` 必须是桌面端能够访问的地址；局域网或 Tailscale
地址只适合开发渠道，市场用户需要公网 HTTPS 对象存储、反向代理或 CDN。

发布前先把 ZIP 上传到不可覆盖的版本路径，再执行：

```bash
export KERNEL_RELEASE_SERVER_URL=https://your-shadowedge-server.example
export KERNEL_PUBLISH_TOKEN='与服务端一致的长随机令牌'

pnpm kernel:release publish \
  --archive /path/to/shadowedge-kernel_156.0.8078.91-proxy-lock-r2_macos_arm64.zip \
  --download-url 'https://cdn.example.com/kernel/releases/156.0.8078.91-proxy-lock-r2/macos/arm64/kernel.zip' \
  --channel beta \
  --severity recommended \
  --notes '修复代理与页面兼容性问题'
```

CLI 会从 ZIP 内的 `kernel-manifest.json` 读取平台、架构和版本，并计算大小与 SHA-256。默认从
`156.0.8078.91-proxy-lock-r2` 推断 Chromium 版本和补丁序号；无法推断时显式传
`--chromium-version` / `--patch-revision`。同一版本、同一平台、同一产物重复登记是幂等的，可用于
追加渠道；不同 ZIP 覆盖同一版本会被拒绝，必须提升完整 `releaseVersion`。

如果希望 CLI 同时上传 ZIP，并由 Go 在每次查询时生成 15 分钟有效的 S3 下载地址，使用
`--s3-upload` 替代 `--download-url`：

```bash
export KERNEL_S3_ENDPOINT='http://your-rustfs:19000'
export KERNEL_S3_REGION='us-east-1'
export KERNEL_S3_ACCESS_KEY='...'
export KERNEL_S3_SECRET_KEY='...'

pnpm kernel:release publish \
  --archive /path/to/shadowedge-kernel_156.0.8078.91-proxy-lock-r2_macos_arm64.zip \
  --s3-upload 's3://shadowedge-kernel/releases/156.0.8078.91-proxy-lock-r2/macos-arm64/kernel.zip' \
  --channel beta \
  --severity recommended
```

`--download-url` 与 `--s3-upload` 必须二选一。对象已存在且 SHA-256 相同时会跳过上传，因此可以安全重试；
同一对象键出现不同 ZIP 时 CLI 会拒绝覆盖。Go 服务端的 `KERNEL_S3_*` 必须配置同一个桶，且只负责签署
GET 地址，不中转内核大文件。若使用外部 CDN，则继续传不可变的 HTTPS 下载地址。

暂停、恢复或撤销：

```bash
pnpm kernel:release status 156.0.8078.91-proxy-lock-r2 --status paused
pnpm kernel:release status 156.0.8078.91-proxy-lock-r2 --status published
pnpm kernel:release status 156.0.8078.91-proxy-lock-r2 --status revoked --reason '发现启动崩溃'
```

客户端只接受发布服务返回的 HTTP(S) 下载地址，渲染进程不能自行传入 URL。下载完成后先校验
SHA-256，安装时再验证 Ed25519 签名、清单和逐文件哈希。安装会切换全局默认版本，但不会修改已有
环境的 `kernelVersion`；运行中的环境未全部停止时，安装会被拒绝，已下载的 ZIP 会保留。

App 打包版首次启动时会把当前内置内核复制到用户数据目录的受管版本区。这样后续 App 升级删除旧
App 包后，已固定旧版本的环境仍有机会启动。若复制失败，启动日志会记录错误且不会把历史环境贸然
回填到新版本；需要先清理磁盘空间或联系技术支持。
