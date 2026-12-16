# @shadowedge/rpa

RPA 工作流 DSL、执行引擎与本地调度器。JUNJIE 桌面端通过本地 RPA Bridge（loopback +
Bearer token）接收工作流，在隔离浏览器实例里按节点图自动执行。

- DSL 事实来源：`@shadowedge/core` 的 `RpaGraph` / `RpaNode` / `RpaNodeKind`
- 引擎实现：`src/engine.ts`（调度）+ `src/executors.ts`（节点执行器）
- 图校验：`src/graph.ts`
- 本地 Bridge 白名单：`apps/desktop/src/main/services/rpa-bridge-server.ts`

## 节点类型

| kind | 用途 | 关键 params | 备注 |
|---|---|---|---|
| `navigate` | 打开 URL | `url`, `timeout`, `waitUntil` | 仅 http/https |
| `click` | 鼠标点击 | `selector`/`selectors`, `timeout` | **不滚动**，取 boundingBox 中心原始坐标 |
| `type` | 逐字符输入 | `selector`, `text`, `clear` | fill 后 pressSequentially，不能发回车 |
| `check` | 勾选/开关 | `selector`, `checked` | `setChecked()`，**自动滚动入视口**，支持 `role=switch` |
| `select` | 原生下拉 | `selector`, `value`/`values` | 走 selectOption |
| `upload` | 上传文件 | `selector`, `path` | setInputFiles，对隐藏 input 有效 |
| `download` | 下载文件 | `key` | 点击并等待 download 事件 |
| `extract` | 读文本/属性 | `selector`, `key`, `attribute?` | 要求元素 attached，严格单匹配 |
| `screenshot` | 截图存证 | `key`, `fullPage` | 产物落到 run 目录 |
| `wait` | 固定等待 | `ms`（≤300000） | |
| `newTab`/`switchTab`/`closeTab` | 标签页管理 | | |
| `condition`/`loop` | 分支与循环 | `left`/`operator`、`body`/`count` | |
| `script` | 页面内执行 JS | `key`, `code`, `input?` | 见下节 |

图级约束：`timeoutMs` 为整轮硬截止（1..3600000）、`maxSteps` 防回边耗尽、
节点 `retries` 0..20、每个定位器最多 5 个候选。

## 字符串插值

节点字符串参数支持 `{{ inputs.xxx }}`、`{{ outputs.xxx }}`、`{{ loop.xxx.index }}`，
由 `executors.ts` 的 `interpolate()` 在执行期替换；普通花括号不受影响。
`script` 节点的结构化 `input` 会递归插值（字符串替换、数字/布尔原样保留）。

## script 节点（页面上下文自动化）

### 什么时候用

引擎的 `click`/`extract` 是刻意精简的鼠标/定位器语义，遇到下面三类问题时不要硬凑选择器，
改用 `script`：

1. **元素在滚动容器折叠区外**——`click` 不做 scrollIntoView，点击会"成功但落空"；
   script 可以先 `el.scrollIntoView()` 再点击。
2. **严格匹配歧义**——同一文本在页面多处出现（如下拉行 + 预览水印），引擎要求唯一匹配；
   script 可以在指定容器作用域内筛选。
3. **渲染时序不确定**——固定 `wait` 要么浪费时间要么不够；script 可以轮询等待元素出现。
4. **DOM 调研**——需要一次拿到元素坐标、class、可见性、滚动容器等结构化信息时，
   一个 dump 型 script 胜过十几次截图试错。

### 执行模型

- `code` 被包装成 `(async function (input) { "use strict"; <code> })`，
  经 Playwright 序列化后注入**页面主世界**执行，支持 `await`。
- IIFE 隔离作用域：代码里可以自由声明 `input`/`document` 等同名变量，不与注入参数冲突。
- 函数无 Node 侧闭包，**只能通过 `input` 传可 JSON 序列化的数据**，不能引用 Node 变量。
- 返回值：字符串原样写入 `outputs[key]`；对象/数组自动 `JSON.stringify`；null/undefined 写 null。
- `code` 上限 512KB。

### 示例

```json
{
  "id": "select_account_it",
  "kind": "script",
  "params": {
    "key": "account_it",
    "input": { "name": "{{inputs.account_name_it}}" },
    "code": "const popup = document.querySelector('.core-select-popup');\nconst target = [...popup.querySelectorAll('.content_98b87')].find(el => el.textContent.trim() === input.name);\ntarget.scrollIntoView({ block: 'center' });\nawait new Promise(r => setTimeout(r, 300));\ntarget.click();\nreturn { ok: true };"
  }
}
```

轮询等待模式（替代拍脑袋的固定 wait）：

```js
for (let i = 0; i < 30; i++) {
  const el = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === input.label);
  if (el) { el.click(); return { clicked: true, polls: i }; }
  await new Promise(r => setTimeout(r, 300));
}
return { clicked: false };
```

### 安全边界

- Bridge 只监听 loopback 且要求 Bearer token；`script` 与其他节点走同一条鉴权链路。
- script 代码只来自本地编译生成的工作流，不接受远端任意下发。
- 新增节点类型必须同时加入 `rpa-bridge-server.ts` 的 `ALLOWED_NODE_KINDS`，否则 Bridge 拒绝入图。

## 引擎硬约束（踩坑备忘）

- **click 不滚动**：离屏元素用 `script` 的 scrollIntoView，或改用 `check`（setChecked 自动滚动）。
- **严格单匹配**：多匹配即失败，没有隐式 first；定位器支持 `role=`/`text=`/`xpath=`/`>> nth=N`，
  **不支持 `:has-text()` 伪类**。
- **type 不能发回车**：搜索类交互必须显式点搜索图标/按钮。
- **extract 要求 attached**（`visible:false, stable:false`）；click/type/check 要求可见且稳定。
- **upload 对隐藏 input 有效**：点上传按钮后直接接 upload 节点，中间不要插 extract。
- XPath 的 `preceding::`/`following::` 轴按 document order 而非视觉顺序，跨区域取元素容易误命中，
  优先用"行容器 class + 文本包含"的就近定位。

## 开发与测试

```bash
cd packages/rpa
npm run build      # tsc -b
npm test           # vitest run，FakePage 覆盖全部执行器语义
npm run typecheck
```

修改执行器后需重启桌面端 dev（`apps/desktop && npm run dev`）才会加载新引擎；
Bridge 端口每次重启随机变化，以 `~/Library/Application Support/@shadowedge/desktop/rpa-bridge.json` 为准。
