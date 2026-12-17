# patches/chromium/156 — Chromium 156.x 补丁集

## 编号规范

- 文件名：`NNNN-<slug>.patch`，从 `0001` 起按 apply 顺序编号，不留空洞。
- 每个补丁必须能独立 `git apply --check` 通过；补丁之间的依赖必须在文件头注释说明。
- 一行一个补丁的索引维护在本文件下方「补丁索引」。

## rebase 流程（升级 Chromium 版本时）

1. 新建 `patches/chromium/<new-major>/`，复制本目录。
2. 在内核源码树：`git checkout <new-tag>` 后逐个 `git apply --check`，
   失败的补丁用 `git apply --3way` 落进去再 `git diff` 重新导出。
3. 全部通过后更新根目录 `chromium.version` 的 tag，并在 PR 里附探针回归报告。

## 画像入口约定

所有补丁只从 `--shadowedge-fingerprint=<base64-json>` 读取画像；
禁止补丁内使用 `Math.random()` / `Date.now()` 参与指纹值（AGENTS.md §4）。

## 补丁索引

| #    | 文件                                     | 内容                                                                                                                                                                                          | 验收                                                  |
| ---- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 0001 | 0001-shadowedge-fingerprint-switch.patch | `--shadowedge-fingerprint=<base64-json>` 开关（content_switches）、随 renderer 进程下发（render_process_host_impl 的 kSwitchNames）、browser 进程早期校验非法值拒启（browser_main_loop Init） | 垃圾值启动 FATAL 拒启；合法值正常启动                 |
| 0002 | 0002-webdriver-always-false.patch        | `Navigator::webdriver()` C++ 层恒 false                                                                                                                                                       | headless/自动化启动下 `navigator.webdriver === false` |

| 0003 | 0003-serviceworker-init-script.patch | `--shadowedge-init-script=<base64-js>` 开关 + renderer 下发 + base64 校验；`WorkerGlobalScope::RunWorkerScript` 在 ServiceWorker 作用域内、SW 自身脚本前求值注入脚本（复用整套 JS 注入层，无第二套指纹逻辑） | SW 内 UA/hc/mem/UA-CH 与画像一致、自有属性为空、探针 SW 4 项全过 |

| 0004 | 0004-screen-webgl-kernel.patch | 新增 `platform/shadowedge_fingerprint.h`（header-only 画像访问器，含 Fnv1a）；`Screen::width/height/avail*/colorDepth` 返回画像值；WebGL `UNMASKED_VENDOR/RENDERER` 返回画像值（Worker OffscreenCanvas 同分支，天然跨世界一致） | 探针 23/23 |
| 0005 | 0005-audio-kernel-noise.patch | `AudioBuffer::getChannelData` 的 **IDL 入口重载**叠加 xorshift 微噪声（每 499 样本、±5e-6），per-buffer 一次性 | 同 156 内核下 JS 与 C++ 注入 audioFp 逐值一致 |
| 0006 | 0006-named-native-tostring.patch | V8 `FunctionPrototypeToString` 仅解包带 ShadowEdge handler 自有标记且 target 为非用户 JS 的 Proxy；普通 Proxy、原型污染、revoked Proxy 保持原行为 | Worker/Blob/Canvas 带名原生串；普通 Proxy 负例与 CreepJS 不回退 |
| 0007 | 0007-network-user-agent-metadata.patch | 浏览器进程从同一画像生成原生 `UserAgentMetadata`，覆盖导航、子资源与 Worker 的 `Accept-CH` 高低熵协商 | 首次请求不偷发高熵头；协商后完整版本、品牌、平台、架构等与画像一致，不泄露真实二进制版本 |
| 0008 | 0008-all-worker-init-script.patch | 将 0003 的 ServiceWorker 原生求值扩展到所有 classic/module Worker 全局作用域；同一脚本在 Worker 自身代码前执行，覆盖 Dedicated、Shared 与嵌套 Worker；注入统一经 Blink `ClassicScript` 生命周期执行，不再直接调用底层 `v8::Script::Run()` | 五类真实 Worker 场景画像一致；Release .73/.91 最小/完整注入均通过；内核模式不再包装 Worker/Blob/URL，也不携带自引用注入源码 |
| 0009 | 0009-launch-token.patch | 浏览器进程原生校验 `EnvelopeCrypto` 的 `auth-token` 信封；每次启动随机 KEK 仅经环境传递，60 秒过期（协议上限），校验后清除环境 | 无令牌、错 KEK、篡改或过期均拒启；桌面驱动合法令牌正常启动 |
| 0010 | 0010-native-proxy-status-infobar.patch | 自定义 Browser 域 `setShadowEdgeProxyStatus`；启动令牌鉴权、路由/备用状态/IP 白名单校验，C++ 固定文案构造全局不可关闭 InfoBar；主路由隐藏，新标签页继承 | 错令牌及非法参数拒绝；备用状态更新、新标签页、多实例、原生 InfoBar 状态读取与关闭回收；旧内核回退 Shadow DOM |
| 0011 | 0011-tab-network-routing.patch | NetworkService 按稳定 Tab ID 执行 auto/proxy/direct；可信导航元数据、逐跳重定向、子资源/Worker/WebSocket 路由及原生三态 InfoBar | 双观察代理覆盖导航、上传、iframe、Worker、WebSocket、共享 Cookie、双 Tab 与多实例；切换不重放在途请求，错误授权拒绝 |
| 0012 | 0012-preserve-tab-routing-load-flags.patch | 在完整 `ConfigureUrlRequest()` 后应用 Tab 直连标记，避免普通子资源与 CORS 预检的 `LOAD_BYPASS_PROXY` 被后续配置覆盖 | 跨域子资源、预检、Worker 与 WebSocket 均按所属 Tab 路由；完整真实回归通过 |
| 0013 | 0013-prevent-non-idempotent-connection-replay.patch | 复用连接写正文失败时，默认非幂等请求不再由网络事务自动换连接重放；显式幂等请求保留原生重试 | 原生参数化测试覆盖显式幂等 POST 可重试与普通 POST 不重试；真实 16MiB 上传中断不重复接收 |
| 0014 | 0014-window-name-label.patch | 将环境名接入原生 `--window-name`，在 macOS 标签栏左侧显示固定名称，160px 超长省略；补齐路由测试桩 | 多实例名称启动配置隔离；原生测试覆盖默认隐藏、长名称、水平顺序和垂直居中 |
| 0015 | 0015-consolidate-proxy-status.patch | 将备用/部分备用/失败状态合并进现有路由 InfoBar；清除旧独立状态条，详细出口与失败域名留在主应用 | 真实双实例探针 24 项通过；覆盖新 Tab、主路由隐藏、参数鉴权与实例隔离 |
| 0016 | 0016-compact-network-route-status.patch | 路由状态迁移到右上角紧凑按钮；点击展示实际主备线路、代理地址和出口 IP；清除旧 InfoBar | 定向原生编译、主备出口单元回归、真实 Chromium 控件与路由冒烟 |
| 0017 | 0017-enforce-proxy-required.patch | 策略 v2 的 `proxyRequired` 在 NetworkService、CDP 与原生控件三层生效；代理环境拒绝/隐藏公网本地直连，无效策略失败闭合到代理；新窗口名开关让旧内核隐藏 direct 控件且新内核保留环境名 | 补丁正向/反向应用检查；Core 与 Kernel 策略单测；新内核真实 Electron 验收通过（普通站、重定向、iframe、WebSocket、Worker，CDP/原生菜单拒绝 direct；百度“妙手”搜索无渲染崩溃） |

| 0018 | 0018-tab-proxy-chain-selection.patch | 在 0011/0012/0017 的 Tab 路由上增加“自动 / 锁定主链 / 锁定备链”；主备独立回环中继与受信 load flags，NetworkService 按 Tab 选链，链路缺失或双标记时失败闭合，不回落自动链或 DIRECT；Dedicated Worker 继承最外层 Tab；原生气泡三档、当前项禁用、切换中与失败回滚；锁定 Tab 不参与全局故障切换统计和自动重开导航。Shared/Service Worker 没有唯一 Tab，仍按原自动/域名规则处理 | `pnpm typecheck` 通过；608 passed / 85 skipped；新内核逐 Tab 主备 smoke 与既有 5 项路由回归通过；真实 Electron 双 Tab 出口、三档点击、Tab 间状态独立、刷新后实际请求与关键截图验收通过 |
| 0019 | 0019-partial-backup-route-display.patch | 自动主备的 `partial-backup` 显示“部分备用 / 按域名自动主备”，不再复用主代理名称、地址和出口；同时列出主备端点，出口标注随当前域名变化，并保留强制代理说明 | 补丁正向/反向应用检查；Chromium 编译通过；639 passed / 85 skipped；真实 Electron 主备故障恢复闭环、原生控件文案与截图、连接计数/百分比及停止后隐藏验收通过 |

**0005 关键教训**：加噪必须放在带 `ExceptionState` 的 IDL 入口重载，而非无异常版——
内部 C++ 路径（如 OfflineAudioContext 渲染结果拷贝）走无异常版，若在空 buffer 上
提前加噪，真实渲染数据 memcpy 时会连噪声一起覆盖，且一次性标记已被消耗。
这对应 JS 版天然特性：proxy 只拦 JS 调用，不拦内部 C++ 调用。

后续：画像的消费（各维度读取）统一从 `CommandLine` 的 `shadowedge-fingerprint`
经 `platform/shadowedge_fingerprint.h` 读取，不各自解析。
0003 提供 ServiceWorker 注入入口，0008 将同一入口扩展到全部 Worker；
chromium-cdp 的 kernel 模式不再走 JS 层 Worker/Blob/URL 包装，Patchright 回退路径保持不变。

## Canvas 决策（T15 收口）

不生成 Canvas C++ 补丁（0006 编号已用于 T16 V8 补丁）。Canvas 继续使用 JS 注入，Screen/WebGL/Audio 才由 0004/0005
接管；不要在 `coveredByKernel` 中添加 `canvas`。同内核专项对照、残余风险和重启条件见
`docs/adr/0005-canvas-stays-js-injection.md`。
