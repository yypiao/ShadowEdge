# Chromium 内核补丁执行方案

目标：解决 JS 注入无法彻底消除的两类差距，并与紫鸟 EngTk2 的内核能力对齐。

1. Dedicated / Shared / Service / Nested Worker 等独立作用域的指纹注入。
2. `Function.prototype.toString.call(nativeFn)` 返回带函数名的原生串。

## 1. 基线原则

- 固定 Chromium 主版本与 commit，不允许 `main` 漂移后直接出包。
- 所有补丁放在 `patches/chromium/<version>/`，按顺序编号，可独立 rebase。
- 画像只通过一个入口传入：启动参数 `--shadowedge-fingerprint=<base64-json>`。
- 渲染进程、Worker、ServiceWorker 共用同一份画像，禁止各自读不同来源。
- 补丁只读取画像，不调用 `Math.random()` / `Date.now()` 参与指纹值计算。

## 2. 补丁点

### P0 启动参数与画像解析

- 新增 `content/public/common/content_switches.cc` 的 `shadowedge-fingerprint`。
- 在浏览器进程解析并校验画像，再随 renderer / worker 进程参数下发。
- 解析失败直接拒绝启动，避免半套画像进入页面。

### P1 自动化痕迹

- `third_party/blink/renderer/core/frame/navigator.cc`：`webdriver` 恒为 false。
- 保留 `--disable-blink-features=AutomationControlled` 之外的自动化开关清理。
- `navigator.plugins` / `mimeTypes` 使用真实 Chrome 的 PDF Viewer 结构。

### P2 Worker / ServiceWorker

- `third_party/blink/renderer/core/workers/worker_navigator.cc`：UA、platform、语言、硬件。
- `third_party/blink/renderer/core/workers/worker_global_scope.cc`：0003 + 0008 在 classic/module
  Worker 自身代码前原生求值同一注入脚本，覆盖 Dedicated / Shared / Service / Nested Worker；
  使用 Blink `ClassicScript` 标准执行入口，避免直接 V8 `Script::Run()` 的 Release 卡死。
- `third_party/blink/renderer/core/workers/worker_navigator_ua_data.cc`：Worker UA-CH。

验收：classic/module Dedicated Worker、SharedWorker、ServiceWorker 与 Blob 嵌套 Worker
内读取 UA、UA-CH、核数、GPU 与主世界一致，且 `Object.getOwnPropertyNames(navigator)` 为空；
kernel 模式不再生成 JS Worker/Blob/URL 包装。

### P3 Screen / WebGL / Audio（已完成）；Canvas（暂缓）

- `third_party/blink/renderer/modules/webaudio/audio_buffer.cc`：浮点样本微扰（0005）。
- `third_party/blink/renderer/modules/webgl/webgl_rendering_context_base.cc`：vendor/renderer（0004）。
- `third_party/blink/renderer/core/frame/screen.cc`：宽高、可用区、色深、pixelDepth（0004）。
- **Canvas C++ 下沉暂不做**：`html_canvas_element.cc` / `canvas_rendering_context_2d.cc`
  不下沉，保留现有确定性 JS 注入，不在 `coveredByKernel` 声明 `canvas`。
  同内核专项对照 20/20；证据、收益边界及重新评估触发条件见 ADR 0005。
  若未来重启，必须同时复现纯色保护、纹理判定、幂等缓存与 alpha 混合语义，
  不能只实现随机像素扰动。

### P4 带名原生 Function.prototype.toString（已完成，0006）

- 入口：V8 `FunctionPrototypeToString`；禁止 JS 层全局 patch。
- 采用 handler 自有标记 + 原生 target 受控解包，不做全局 Proxy 解包，不复制名称表。
- `LookupIterator::OWN` 防原型污染；用户 JS target 永不解包，避免源码泄漏。
- 验收已达：Worker 返回 `function Worker() { [native code] }`，普通/Revoked Proxy
  保持匿名原生串，CreepJS 0%/0%，os1 全量 40/40。设计与报告见 ADR 0006。

### P5 网络层 UserAgentMetadata（0007）

- `components/embedder_support/user_agent_utils.cc`：浏览器进程从同一画像生成
  原生 `UserAgentMetadata`，覆盖 `Accept-CH` 协商后的完整版本列表、平台版本、
  架构、位宽、型号与 form-factors。
- 保留 Chromium 原生协商语义：首次请求只发送低熵头，不无条件附加全部高熵头。
- 验收使用本地真实服务端比较首跳/次跳请求；页面 UA-CH 与服务端高低熵头必须同源，
  历史画像不得泄露当前自研二进制的真实完整版本。

### P6 一次性启动令牌（0009）

- 主进程在每次启动时生成随机 256 位 KEK、随机 DEK/IV 与 nonce，复用
  `EnvelopeCrypto` 的 `auth-token` 用途生成 60 秒短期信封令牌（0009 协议上限）。
- 密文令牌经 `--shadowedge-launch-token` 传入；KEK 只经本次子进程环境
  `SHADOWEDGE_LAUNCH_KEK` 传递，不写磁盘、不编入应用或内核。
- 浏览器进程在 `BrowserMainLoop::Init()` 用 BoringSSL AES-256-GCM 解封并校验版本、
  nonce、签发时间与过期时间，然后立即清除 KEK 环境变量。缺失、错密钥、篡改或过期均拒启。
- 该机制防止无 launcher 的直接浏览器启动，不等同于内核文件完整性签名，也不宣称抵御
  已控制本机账户的逆向或内存读取。分发包哈希/签名属于 T17B。

### P7 原生代理状态 InfoBar（0010）

- Browser 域新增 `setShadowEdgeProxyStatus`，仅接受当前实例启动令牌；C++ 再次校验路由、
  备用出口状态和 IPv4/IPv6，固定构造提示文案，禁止网页任意文本进入浏览器框架 UI。
- 带 ShadowEdge 启动令牌的实例创建集中式 `BrowserInfoBarManager`，注册全局、不可关闭、
  跨导航保留的 InfoBar；主路由隐藏，备用/部分备用/失败状态更新，新标签页自动继承。
- `getShadowEdgeProxyStatus` 使用同一鉴权读取真实原生 InfoBar 数量和文案，供多实例、
  新标签页和主路由隐藏验收；不向渲染进程开放。
- 驱动移除 Patchright 默认的 `--disable-infobars`；旧内核方法不存在或创建失败时，仅提示层
  回退 Shadow DOM，网络失败分流监听保持启用。

### P8 按 Tab 网络路由（0011、0012）

- `--shadowedge-network-policy` 传版本化平台域名表与 `proxyRequired`；NetworkService 对每个请求执行 auto/proxy/direct，代理环境禁止公网 direct。
- Frame Factory 保存稳定 Tab ID 与平台分类；可信浏览器导航另外把元数据放进 `ResourceRequest`，确保共享
  Factory 的每次重定向仍读取正确 Tab。渲染进程携带的该元数据会被清除，不能选择其他 Tab 的策略。
- 导航按目标站重新分类；子资源继承平台 Tab，WebSocket 在浏览器入口计算直连标志。内网/环回目标始终直连。
- Page 域方法经启动令牌鉴权；原生 InfoBar 142 提供三态切换。模式变更只影响新连接，不刷新或重放业务请求。
- 0012 在 `ConfigureUrlRequest()` 完成后设置 `LOAD_BYPASS_PROXY`，避免普通子资源与 CORS 预检的直连标记被覆盖。
- 完整内核及双观察代理真实验收已完成：跨域导航/重定向、上传、Dedicated/Shared/Service Worker、iframe、
  WebSocket、共享 Cookie、同环境双 Tab 与多 Chromium 实例均通过，详见 `docs/NEXT_TASKS.md` T68/T69。

### P9 非幂等请求连接失败防重放（0013）

- `HttpNetworkTransaction::ShouldResendRequest()` 对默认幂等性的 POST、上传及其他非幂等方法不再因复用连接写正文失败而自动换连接重发；原错误返回调用方，由产品决定后续新连接路由或等待用户显式重试。
- 显式 `IDEMPOTENT` 请求以及按 HTTP 方法判定为幂等的默认请求保留 Chromium 原生重试行为，不扩大禁用范围。
- 原生参数化测试同时覆盖“显式幂等 POST 写失败后重试成功”和“普通 POST 写失败只返回原错误”，真实 Chromium 另以 16MiB multipart 验证中断不重复接收、显式重试才经备用上传。

### P10 原生环境窗口名称（0014）

- 启动配置将 `BrowserProfile.name` 传入 Chromium 原生 `--window-name`；每个浏览器进程只读取自身环境名，网页标题不能覆盖该标识。
- macOS 隐藏系统标题栏时，在标签栏左侧、窗口控制按钮之后显示同一原生名称；最大宽度 160px，超长省略并保留完整名称与悬停提示，标签页标题和拖拽行为不变。
- 原生浏览器测试覆盖默认不显示、长名称省略、控件水平顺序与垂直居中；同时补齐 `TestNetworkContext` 的 T68 路由纯虚方法空实现，消除原生测试目标的已知编译阻断。

### P11 代理状态与路由工具条合并（0015）

- 备用、部分备用及主备不可用状态复用现有路由 InfoBar，不再额外显示一条“备用 IP 确认中”，减少页面顶部重复占位。
- 顶部仅保留固定紧凑状态；备用出口 IP、失败域名、链路上下文和恢复操作统一留在桌面主应用的代理链路面板。
- 状态更新仍要求启动令牌并校验参数；旧独立状态条会主动清除，主路由恢复后仅隐藏状态摘要，不影响路由切换按钮。

## 3. 构建流水线

```bash
# 一次性环境
fetch --nohooks chromium
cd src && ./build/install-build-deps.sh

# 固定版本
git checkout <pinned-chromium-tag>
gclient sync --with_branch_heads --with_tags

# 应用补丁
for patch in patches/chromium/<version>/*.patch; do git apply "$patch"; done

# 构建
gn gen out/ShadowEdge --args='
  is_debug=false
  symbol_level=0
  is_component_build=false
  enable_nacl=false
  blink_symbol_level=0
'
autoninja -C out/ShadowEdge chrome
```

产物：`out/ShadowEdge/Chromium.app`（macOS）/ `chrome`（Linux）。签名、公证和自动更新不在本仓库处理。

## 4. 验证与发布门槛

1. `pnpm typecheck && pnpm test` 全绿。
2. `pnpm probe -- --seed kernel-check --proxy os1 --fail-under 40` 全绿（Patchright 回退为 31）。
3. CreepJS：`0% headless`、`0% stealth`。
4. 全 Worker 探针：classic/module/shared/service 与嵌套 Worker 的 UA/UA-CH/GPU/核数与主世界一致。
5. `Function.prototype.toString.call` 命名原生串检查通过。
6. 同一 `seed` 在 JS 版本与内核版本产出完全相同的画像值。

## 5. 工程边界

- 不把 Chromium 源码放进主仓库；主仓库只存补丁、构建参数和校验脚本。
- 不允许在补丁里引入网络请求、遥测或账号数据。
- 补丁失败时回退到现有 Patchright 驱动，并明确标记 `kernel: chromium-cdp`。
