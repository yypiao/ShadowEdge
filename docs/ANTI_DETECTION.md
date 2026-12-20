# 反检测技术方案

## 1. 为什么最终不能只靠 JS 注入

主流指纹浏览器（含紫鸟部分维度）用 `Page.addScriptToEvaluateOnNewDocument` 注入脚本覆写 `navigator` 属性。这种方案的暴露点：

1. **函数 toString 泄露** —— 被覆写的原生函数 `Function.prototype.toString` 结果异常，探针一测就露。
2. **原型链痕迹** —— `Object.getOwnPropertyDescriptor` 可看出属性从 getter 变成 value，或 descriptor 的 `configurable` 异常。
3. **执行时序竞争** —— 注入脚本在页面首个 script 之前执行不总是可靠，iframe / worker 场景经常漏覆盖。
4. **Worker 上下文逃逸** —— `new Worker()`、`SharedWorker`、`ServiceWorker` 有独立全局对象，JS 注入难以全覆盖，探针在 Worker 里读原始值即可穿透。
5. **CDP 自身痕迹** —— `Runtime.enable` 会让 `console` 行为变化，`Error.stack` 出现异常帧。

ShadowEdge 分两阶段推进：当前阶段以 **Patchright + 主世界 init script** 为唯一主驱动，
先在不引入 C++ 工具链的前提下把可检测面压到第三方探针可接受的水平；高风控场景再升级到
**Chromium 源码级补丁**，在 C++ 层拦截 Blink API，从渲染引擎内部返回画像值。两条路线共享同一份
`FingerprintProfile` 和探针矩阵，迁移时不允许破坏 seed 可复现性。

## 2. C++ 内核阶段补丁清单

以下为阶段二目标，不代表当前 Patchright 路线已经完成；当前已落地的过渡能力见 §6。

### 2.1 自动化痕迹清除

| 目标                           | 补丁位置                                             | 做法                                                |
| ------------------------------ | ---------------------------------------------------- | --------------------------------------------------- |
| `navigator.webdriver`          | `third_party/blink/renderer/core/frame/navigator.cc` | 直接返回 `false`，移除 `--enable-automation` 的联动 |
| `window.cdc_*` 变量            | ChromeDriver 注入点                                  | 不使用 ChromeDriver，改用直连 CDP                   |
| `Runtime.enable` 痕迹          | `content/renderer/`                                  | 延迟启用，或用 isolated world 执行                  |
| `--enable-automation` infobar  | `chrome/browser/ui/`                                 | 移除 switch 检测                                    |
| `navigator.plugins` 为空       | `navigator_plugins.cc`                               | 注入符合真实 Chrome 的 PDF Viewer 等 5 项           |
| `navigator.mimeTypes` 为空     | 同上                                                 | 与 plugins 对应填充                                 |
| `Notification.permission` 异常 | permission 模块                                      | headless 下返回 `default` 而非 `denied`             |
| `chrome.runtime` 缺失          | `extensions/renderer/`                               | 保留最小 `chrome` 对象骨架                          |

### 2.2 指纹维度伪造

| 维度         | 拦截点                                                | 策略                                                                          |
| ------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Canvas 2D    | `CanvasRenderingContext2D::getImageData`, `toDataURL` | 按 seed 对纹理像素施加确定性微扰；纯色块/边界保持原样，无落点时直接走原生编码 |
| WebGL        | `WebGLRenderingContext::getParameter`                 | 替换 `VENDOR`/`RENDERER`/`UNMASKED_*`；`readPixels` 施加噪声                  |
| AudioContext | `AudioBuffer::getChannelData`, `AnalyserNode`         | 对浮点样本乘以 seed 派生的极小系数                                            |
| ClientRects  | `Element::getBoundingClientRect`                      | 对返回值加 seed 派生的亚像素偏移                                              |
| 字体枚举     | `FontCache::GetFontData`                              | 仅命中白名单字体，其余回退默认字体                                            |
| WebRTC       | `PeerConnection` ICE 候选生成                         | 用代理出口 IP 替换本地候选，或完全禁用 mDNS 候选                              |
| 时区         | `blink::TimeZoneController`                           | 从环境配置读取，不读系统时区                                                  |
| 语言         | `Navigator::languages`                                | 从环境配置读取                                                                |
| 地理位置     | Geolocation service                                   | 返回代理出口 IP 对应坐标                                                      |
| 硬件参数     | `Navigator::hardwareConcurrency`, `deviceMemory`      | 从环境配置读取                                                                |
| 媒体设备     | `MediaDevices::enumerateDevices`                      | 返回配置的虚拟设备列表，deviceId 由 seed 派生                                 |
| Battery      | `BatteryManager`                                      | 返回配置值                                                                    |
| Screen       | `Screen::width` 等                                    | 从环境配置读取，且 `availHeight` 需减去合理任务栏高度                         |

### 2.3 一致性闸门

**指纹伪造最常见的翻车不是某一项被识破，而是各项互相矛盾。** 平台风控看的是组合合理性：

- UA 说 Windows，但 `navigator.platform` 是 `MacIntel` → 立刻判定异常。
- UA 说 Chrome 131，但 Client Hints `fullVersion` 是 130 → 异常。
- 时区 `Asia/Shanghai`，但代理出口在美国 → 异常。
- 地理坐标在纽约，但时区为 `Europe/Berlin` → 异常；坐标与代理出口相距过远同样异常。
- 屏幕 `1920x1080` 但 `availHeight` 也是 `1080`（无任务栏）→ 可疑。
- WebGL renderer 是 Apple M1，但 UA 是 Windows → 异常。
- v2 画像中 Apple GPU 却声明 `architecture=x86`，或 Intel/AMD GPU 却声明 `architecture=arm` → 高风险组合；v1 的 x86 + Apple GPU 可能是 Rosetta，只告警不阻断。
- macOS UA-CH `platformVersion` 使用 `14_6` 等 UA 字符串格式，而不是 `14.6.0` 点分格式 → v1 告警，v2 拒绝。
- v3 画像中已知 GPU 与 CPU 逻辑处理器、内存档位不属于同一整机范围 → 拒绝；例如 Apple M1 Pro 不应出现 16 逻辑处理器或 8GB 上报内存。
- `maxTouchPoints > 0` 但 macOS 平台 → 异常。

`auditFingerprint()` 在保存地理覆盖项和启动前强制校验这些交叉约束，不通过则拒绝保存/启动并抛 `E_FINGERPRINT_INCONSISTENT`。坐标反查对时区边界做邻点容差，并允许时钟规则相同的 IANA 区域，避免把合法配置误判为伪造。这是相对竞品的关键增强 —— 宁可不启动，也不要用一个自相矛盾的身份去登录。

实现位于 `packages/fingerprint/src/consistency.ts`，同时校验 UA/UA-CH 版本同源、
屏幕可用区差值、macOS 触摸点、内存 2 的幂、Apple/D3D11/SwiftShader GPU 矛盾与平台字体子集。
使用版本化 UA catalog 的环境会把 `catalogVersion` 持久化到画像；审计自动选择同一份素材快照。当前新建环境绑定 `156.0.8078.91`；131 与 156.0.8078.73 历史快照只读，并用固定 seed 的完整画像 SHA-256 回归防止升级漂移。
旧画像缺省该字段时回退 131 内置快照；未知、缺失或损坏的快照不会被静默替换，显式 `overrides` 仍需在审计时传入。

画像生成规则另有 `portraitVersion`：历史画像缺省为 v1，保持原 seed 的完整字段不变；v2 不改变随机抽取顺序，只在生成或显式迁移时把 macOS UA-CH 平台版本规范化为点分格式，并让 `architecture` 与 Apple/Intel/AMD GPU 的常见整机组合一致。v3 先保留原有确定性随机序列，再把已知 GPU 的硬件档位收敛到整机范围；生成后立即执行完整一致性检查，若自定义素材产生矛盾，则使用 `原 seed + 尝试序号` 派生的候选重选，最多 24 次，仍不合法就抛 `E_FINGERPRINT_INCONSISTENT`，不会勉强保存。审计会按画像自身版本重放派生规则，旧版风险通过 `warnings` 披露，不会在应用升级时悄悄改变现有环境；主动点击“随机更换指纹”时因为本来就要生成全新身份，会使用当前 v3 规则。其他老环境需要修复时仍应逐环境显式迁移并重新验证。

当前 v3 验证矩阵：

| 平台 / GPU | 必须满足的组合 |
| --- | --- |
| macOS / Apple M1 Pro | `architecture=arm`，`hardwareConcurrency=8或10`，`deviceMemoryGb=16或32` |
| Windows、Linux / Intel UHD Graphics 620 | x86，`hardwareConcurrency=4/8/12`；内存仍取合法的 4/8/16/32GB 档位 |
| Linux / 无专用 GPU 素材 | 使用 Mesa OpenGL 候选，不回退到 Windows D3D11 或 Apple Metal |
| 全部平台 | 每个平台至少 100 个 seed 完整生成、重复生成与审计；另对 60 个强制 M1 Pro seed 和重选/耗尽路径做回归 |

新 GPU 型号的整机规则只能追加到 `hardware-policy.ts`，同时补充对应反例和批量 seed 测试；不能用单一 seed 的人工抽查代替矩阵验证。未知型号保持保守的通用范围，不凭猜测添加限制。

### 2.4 跨版本画像与注入闸门

- 环境除 `fingerprint.catalogVersion`、`kernelVersion` 外，还持久化 `injectionVersion`。migration 26 将既有环境明确归为 `v1`，不修改画像 JSON；旧备份缺省同样按 `v1` 导入。
- `packages/fingerprint/test/fixtures/fingerprint-v1.json` 冻结 131、156.0.8078.73 两个历史版本和 156.0.8078.91 当前新店版本，包含完整画像、catalog 摘要及 shield/kernel 两种 Window/Worker 注入脚本摘要。
- `test/golden.test.ts` 逐字段重放 UA/CH、屏幕、WebGL、Canvas、Audio、字体、WebRTC、Worker 相关画像与注入产物。历史 catalog 或注入实现的任何字节变化都会失败，不能只更新期望摘要来让旧店漂移。
- Patchright 与自研 Chromium 驱动都使用环境固定的注入版本。内核灰度克隆和确认只改变 `kernelVersion`，不会顺带切换 catalog 或注入算法。
- 未注册的算法版本抛出 `E_FINGERPRINT_VERSION_UNSUPPORTED` 并停止读取/启动。未来必须变更算法时，新增版本和显式迁移入口、保留 v1 及其 golden；禁止原地修改 v1 或由普通应用升级自动迁移老店。
- 桌面 `package` / `dist` 的打包脚本会先运行 `pnpm --filter @shadowedge/fingerprint test:golden`，失败即停止发布。

## 3. 代理与网络层

- **DNS 全走代理** —— `--proxy-server` 配合 `--host-resolver-rules` 防止 DNS 泄露暴露真实 ISP。
- **QUIC 禁用** —— `--disable-quic`，避免 UDP 绕过 HTTP 代理。
- **出口地理对齐** —— 启动前用 `ProxyHealth.geo` 校正环境的 timezone / languages / geolocation；出口与画像时区严格一致，二者都有坐标时距离不得超过 1000 km，避免 IP 地理库的城市级偏差误伤正常环境。
- **IP 质量风控** —— 出口 IP 若被标记为数据中心或黑名单，启动前告警。
- **链式代理** —— 环境级 `proxyUpstreamIds` / `backupProxyUpstreamIds` 支持入口、中转和出口的有序多跳链；旧节点级 `upstreamId` 仅用于迁移。

## 4. 行为层（Phase 4+）

指纹过关后，平台风控的下一层是行为特征。RPA 引擎需要：

- 鼠标轨迹用贝塞尔曲线而非直线跳转
- 输入速度带人类化抖动（80–260ms 间隔，含偶发退格）
- 页面停留时长符合对数正态分布
- 滚动带惯性与回弹

## 5. 验证方法

`experiments/probes/run.mjs` 跑真实产品链路，并用 CreepJS / BrowserLeaks / Pixelscan 交叉验证：

1. **唯一性** —— 100 个环境的指纹哈希两两不同。
2. **稳定性** —— 同一环境重启 20 次，指纹哈希不变。
3. **一致性** —— 交叉约束全部满足。
4. **隐蔽性** —— 第三方检测站（CreepJS / BrowserLeaks / Pixelscan 等）无自动化告警。
5. **隔离性** —— 环境间 Cookie / Storage / IP 互不可见。

2026-11-05 真实 Release `156.0.8078.91` 复测：外站 40/40，真实代理本地矩阵 16/16、20 次重启零漂移；证据见 `docs/NEXT_TASKS.md` T40/T41 及对应 JSON 报告。

## 6. 探针回归实测记录（2026-10-21，os1 德国双跳链路）

基线报告：

- os1 德国：`experiments/probes/results/os1-final-audit-1792553903844.json`，seed `ps-final-audit`，**27/27**。
- os2 英国：`experiments/probes/results/os2-final-audit-1792554019160.json`，seed `ps-final-audit`，**27/27**。

通过 `pnpm probe -- --seed <seed> --proxy os1|os2 --label <name>` 复现。

| 观测点                                   | 结果                                                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| CreepJS                                  | `0% headless`、`38% like headless`、`0% stealth`、`lies = 0`                                                                            |
| BrowserLeaks                             | 无 WebRTC 本机 IP 或非出口公网 IP 泄漏                                                                                                  |
| Pixelscan Browser / Location / Bot check | 全部通过                                                                                                                                |
| Pixelscan Fingerprint                    | `No masking detected`                                                                                                                   |
| Pixelscan Proxy                          | `Proxy detected`：os1/os2 为静态住宅/ISP 代理，ip-api 显示 `hosting=false`、`proxy=false`；Pixelscan 仍按代理检测库单独标记，不伪造绕过 |
| Pixelscan 综合                           | `nonProxyConsistent = true`（除代理类型外所有非代理因素一致）                                                                           |

本轮修复的深层问题：

| 漏洞                | 现象                                                                                                        | 修复                                                                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker 源码读取失败 | Pixelscan 禁止同步 XHR 读取 `blob:` URL，旧包装静默回退，Worker 暴露真实 `Chrome/156 + Apple M4`            | 在 `Blob` 构造与 `URL.createObjectURL()` 时登记源码，Worker 构造直接取用；不再依赖 XHR                                                             |
| Worker GPU 裸奔     | Worker 无 `WebGLRenderingContext` 全局构造器，OffscreenCanvas 返回的上下文未被覆盖                          | 包装 `OffscreenCanvas.prototype.getContext`，从实例原型套用 WebGL spoof；兼容 `WorkerNavigator.prototype`                                          |
| Canvas 噪声可被回读 | 持久修改原画布会让重复读取累积漂移，并可能破坏纯色检测块                                                    | `toDataURL` 先做 8×8 网格纯色采样；纯色直接原生编码；纹理才复制到临时画布，并只在 5×5 邻域颜色数 ≥5 的位置落点；`getImageData` 只改返回副本        |
| UA / UA-CH 不一致   | HTTP Client Hints 不受页面 JS 注入影响，服务端看到内核真实版本；Playwright 还会从含 `Intel` 的 Mac UA 重推 `x86/14_6` | 低熵头由 `buildClientHintHeaders()` 覆盖；0007 在浏览器进程统一原生 `UserAgentMetadata`；chromium-cdp 改用 `--user-agent` 且不传 Playwright UA，避免 CDP 元数据覆盖 |
| Navigator 伪造痕迹  | 属性挂在 `navigator` 实例上，`Object.getOwnPropertyNames(navigator)` 非空                                   | 全部属性定义到 `Navigator.prototype` / `WorkerNavigator.prototype`                                                                                 |
| SDP 候选泄漏        | 只过滤 ICE 事件时，`localDescription.sdp` 仍含 host/srflx IP；mDNS 候选因正则只认 IP 字符集而漏删           | 同步过滤 `c=` 与 `a=candidate` 行；地址匹配改为 `[^\s]+`，覆盖带连字符的 mDNS；`0.0.0.0` / `::` 归为 unspecified                                   |
| 包装函数 toString   | Worker / SharedWorker 包装器暴露源码；Proxy 默认返回 32 字符匿名原生串，Pixelscan C14 直接判失败            | Proxy 增加 `toString` / `name` get 陷阱：`fn.toString()` 返回带名原生串（`toDataURL` 为 38 字符），`Function.prototype.toString.call` 仍不泄漏源码 |
| Worker 注入中断     | Canvas 噪声代码在 Worker 中引用不存在的 `CanvasRenderingContext2D`，整段 Worker 注入抛错并超时              | 给 Canvas 原型方法循环加 `typeof CanvasRenderingContext2D !== "undefined"` 守卫                                                                    |
| Screen 实例属性     | `screen` 被挂成实例自有属性，`Object.getOwnPropertyNames(screen)` 从 `[]` 变成 5 项                         | 改挂 `Screen.prototype`；实例自有属性恢复为空                                                                                                      |
| 固定 viewport       | Playwright 固定设备指标仿真导致窗口缩放、macOS 全屏后 `innerWidth / innerHeight / clientWidth` 仍不变化     | 使用 `viewport: null` 跟随真实窗口；`screen.*` 继续表示显示器逻辑尺寸并保持画像稳定，DPR 仍由主世界注入                                            |
| screen 位深矛盾     | `colorDepth` 被改成 24，但 `pixelDepth` 仍是宿主机的 30                                                     | `pixelDepth` 与 `colorDepth` 同源返回画像值                                                                                                        |
| DPR descriptor      | 只定义 `window.devicePixelRatio` getter，原生 setter 被覆盖成 `undefined`                                   | 保留原生 descriptor 的 setter，并让 getter 继续返回画像值                                                                                          |
| UA-CH 实例属性      | 手工构造的 `userAgentData` 带 `brands/mobile/platform/getHighEntropyValues` 自有属性                        | 返回原生对象，getter/method 全部落在 `NavigatorUAData.prototype`；`brands` 每次返回新的冻结数组                                                    |
| MediaDevices 源码   | `enumerateDevices` 挂成实例方法，`toString()` 直接输出注入用 async 源码                                     | 改为 `MediaDevices.prototype` 上的 Proxy 方法，实例无自有属性，`toString()` 为原生串                                                               |
| WebRTC / Battery    | WebRTC 包装把 `addEventListener` / `onicecandidate` / `localDescription` 挂到连接实例；battery 同样落到实例 | WebRTC 改为原型级拦截（构造器保持原生）；BatteryManager 属性改挂原型；实测实例自有属性均为空                                                       |
| 跨版本画像漂移      | 应用升级新增素材或修改注入代码后，旧环境的 UA/CH、Canvas、Audio、Worker 等结果发生变化                     | 环境固定 catalog / 注入 / 内核版本；三代完整画像与双策略注入 golden 进入每次 Release，历史版本失败即阻断发布                                     |

修复后 Worker 实测与画像一致：UA `Chrome/131`、UA-CH `Chromium/Google Chrome 131`、
`hardwareConcurrency = 12`、GPU `Google Inc. (Apple) / Apple M1 Pro`、`navigator` 无自有属性；
同一 seed 重复读取 Canvas 与像素结果稳定，纯色块像素严格保持 `255,0,0,255`。

Pixelscan 的 `checkFingerprintMasking()` 组合判定已逐项核对：固定红块哈希、Worker 跨世界、
UA / Client Hints、平台 / 语言 / 硬件合理性、字体与 OS 匹配、纯色 Canvas 噪声检测均通过。
其中 C14 `canvasNoiseOn2d()` 会校验 `toDataURL.toString()` 长度必须为 38/42，并读取 14 个纯色块；
这两点分别由「命名 toString」与「纯色保护」修复。

**已知边界**：chromium-cdp 内核经 0003 + 0008 已覆盖 classic/module、Shared、Service 与
嵌套 Worker，真实五路测试确认核数、内存等画像一致，不再依赖递归 JS 包装；
Patchright 回退驱动仍使用 JS Worker 包装，嵌套 Worker 不递归覆盖，ServiceWorker 通过删除原型上的能力属性迫使探针回退；删除后 `"serviceWorker" in navigator` 必须为 `false`，不能只把值改成 `undefined`，否则 TikTok 等站点会在能力检测通过后调用不存在的方法并中断启动；
chromium-cdp 内核经 0006 已让 `Function.prototype.toString.call(Worker/Blob)` 返回带名原生串，
普通 Proxy 行为不变；Patchright 回退路径仍为匿名原生串。JS 全局补丁会让 CreepJS stealth
升到 20%，保持禁用；
静态住宅/ISP 代理仍会被 Pixelscan 单独标为 `Proxy detected`，这属于代理检测而非指纹伪装失败；
os1 德国与 os2 英国两组住宅代理均已复跑，非代理因素全部通过，Pixelscan 无 `masking detected`。
