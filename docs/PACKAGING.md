# 钧界 JUNJIE macOS 安装包

## 一键打包

当前打包流程针对 **Apple Silicon（arm64）Mac**，会把 Electron、桌面应用和锁定版本的自研 Chromium 一起装入 `.app`，不依赖开发仓库或外置构建硬盘。

```bash
cd /Users/mac/ShadowEdge
./scripts/build-installer.sh
```

该脚本会依次执行类型检查、普通测试、DMG 构建、`hdiutil verify` 完整性校验和 SHA-256 生成，
完成后自动在 Finder 中选中安装包。校验文件与 DMG 同目录，扩展名为 `.sha256`。
如不希望自动打开 Finder：

```bash
SHADOWEDGE_NO_OPEN=1 ./scripts/build-installer.sh
```

只调用底层构建命令（不执行上述完整检查）：

```bash
pnpm --filter @shadowedge/desktop dist
```

脚本会：

1. 构建主进程、preload、渲染层和指纹目录。
2. 从 `chromium.version` 读取锁定版本，并校验 Chromium `Info.plist`，防止误装旧开发内核。
3. 将 Chromium 复制到 `apps/desktop/build/kernel/`（该目录不会提交到 Git）。
4. 生成 Apple Silicon DMG。

产物位于：

```text
apps/desktop/release/JUNJIE-0.1.0-macOS-arm64.dmg
```

如需只生成可直接运行的 `.app` 目录：

```bash
pnpm --filter @shadowedge/desktop package
```

产物为 `apps/desktop/release/mac-arm64/JUNJIE.app`。

## 指定其他正式内核

默认优先使用：

```text
/Volumes/ChromiumBuild/chromium/src/out/ShadowEdge/Chromium.app
```

也可显式指定；版本必须与 `chromium.version` 完全一致：

```bash
SHADOWEDGE_KERNEL_EXECUTABLE=/absolute/path/to/Chromium.app/Contents/MacOS/Chromium \
  pnpm --filter @shadowedge/desktop dist
```

## 在另一台 Mac 安装

1. 将 DMG 复制到同为 Apple Silicon 的目标 Mac。
2. 双击 DMG 中的 **`安装 JUNJIE.command`**。安装程序会将 APP 复制到“应用程序”，执行
   `xattr -dr com.apple.quarantine /Applications/JUNJIE.app`，验证签名并打开 APP。
3. 也可以手动把 `JUNJIE` 拖入“应用程序”。当前包使用 ad-hoc 资源签名，但未使用 Apple Developer ID
   签名和公证。首次打开如被 Gatekeeper 拦截，在“应用程序”中右键 `JUNJIE` →“打开”，确认后再启动。
4. 在“设置 → 浏览器内核”中应显示“可正常使用”和“可用于启动环境”。普通设置页不展示可执行文件绝对路径或严格模式；打包验收仍需确认实际使用应用自己的 `Contents/Resources/kernel/Chromium.app`，且默认不回退 Patchright。

如果 macOS 仍提示“已损坏”，确认安装包来源可信后，在目标电脑“终端”执行：

```bash
xattr -dr com.apple.quarantine /Applications/JUNJIE.app
open /Applications/JUNJIE.app
```

该命令只移除本应用的下载隔离属性，不会关闭 Gatekeeper。打包流程会在生成 DMG 前自动重新签名并验证主程序、
Electron 组件和内置 Chromium，修复因打包改变资源而导致的签名失效。DMG 中也附有“安装说明.txt”。

公开分发前仍需配置 Apple Developer ID、签名、公证和应用图标；当前 DMG 适合内部受控测试。

## 配置与数据边界

安装包**不包含**开发机上的以下数据：

- 环境、Cookie、LocalStorage、账号和代理密码
- 本地 SQLite 数据库
- Clash Verge 订阅及节点凭据

这些数据留在各电脑的 Electron `userData` 目录。迁移环境应使用应用内的加密备份/迁移能力。

普通 HTTP/SOCKS5 代理开箱可用。使用 Clash Verge 节点时，目标电脑需要安装 Clash Verge、准备同名节点；钧界只保存节点引用，节点缺失会明确报错而不会直连。Windows 和 Intel Mac 需要对应平台的 Electron/Chromium 构建，不能使用本 arm64 DMG。

账号云同步服务不内嵌在桌面 APP 中。安装包默认连接 `https://br.lankun.xyz`，目标电脑在“设置 → 账号与云同步”直接登录即可。自建服务由部署方通过 `SHADOWEDGE_SERVER_URL` 预置，局域网地址形如 `http://<主机IP>:8787`；HTTP 仅限可信局域网，公网部署应使用 HTTPS。服务主机地址不再向普通用户展示；已保存自定义主机的设备继续沿用原配置，修改或清理受控配置由部署/技术支持处理。

## 本次验收

2026-11-18 已验证：

- 打包后的 `.app` 使用自身 Resources 中的 Chromium `156.0.8078.91`，未引用 `/Volumes` 开发路径。
- 默认严格内核模式生效，可从打包应用创建、启动和停止真实环境。
- DMG 通过 `hdiutil verify` 完整性检查。
