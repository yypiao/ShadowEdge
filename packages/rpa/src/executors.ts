import { chmodSync } from 'node:fs';
import { ShadowEdgeError } from '@shadowedge/core';
import type { RpaNode, RpaNodeKind } from '@shadowedge/core';
import type { RpaNodeExecution, RpaNodeExecutor, RpaPage } from './session.js';

const mousePositions = new WeakMap<RpaPage, { x: number; y: number }>();

export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ShadowEdgeError('E_RPA_CANCELLED', 'RPA 运行已取消', { retryable: false });
  }
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new ShadowEdgeError('E_RPA_CANCELLED', 'RPA 运行已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function nodeError(node: RpaNode, message: string): ShadowEdgeError {
  return new ShadowEdgeError('E_RPA_NODE_FAILED', `节点 ${node.id}: ${message}`, {
    details: { nodeId: node.id, kind: node.kind },
  });
}

export function interpolate(value: string, execution: RpaNodeExecution): string {
  return value.replace(
    /\{\{\s*(inputs|outputs|loop)\.([\w-]+)(?:\.(index))?\s*\}\}/g,
    (_match, namespace: string, key: string, suffix: string | undefined) => {
      if (namespace === 'loop') {
        if (suffix !== 'index' || execution.loopIndices[key] === undefined) {
          throw nodeError(execution.node, `loop.${key}.index 不在有效循环作用域内`);
        }
        return String(execution.loopIndices[key]);
      }
      const source = namespace === 'inputs' ? execution.inputs : execution.outputs;
      const resolved = source[key];
      if (resolved === undefined || (resolved !== null && typeof resolved !== 'string' &&
        typeof resolved !== 'number' && typeof resolved !== 'boolean')) {
        throw nodeError(execution.node, `${namespace}.${key} 必须是已产生的字符串、数字或布尔值`);
      }
      return resolved === null ? '' : String(resolved);
    },
  );
}

function requiredString(execution: RpaNodeExecution, key: string): string {
  const value = execution.node.params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw nodeError(execution.node, `${key} 必须是非空字符串`);
  }
  return interpolate(value, execution);
}

function optionalNumber(execution: RpaNodeExecution, key: string, fallback: number): number {
  const value = execution.node.params[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw nodeError(execution.node, `${key} 必须是非负数字`);
  }
  return value;
}

function optionalBoolean(execution: RpaNodeExecution, key: string, fallback: boolean): boolean {
  const value = execution.node.params[key] ?? fallback;
  if (typeof value !== 'boolean') throw nodeError(execution.node, `${key} 必须是布尔值`);
  return value;
}

function nodeTimeout(execution: RpaNodeExecution, requested: number): number {
  throwIfCancelled(execution.signal);
  const remaining = execution.deadlineAt - Date.now();
  if (remaining <= 0) throw new ShadowEdgeError('E_RPA_CANCELLED', 'RPA 运行已超过总截止时间');
  return Math.max(1, Math.min(requested, remaining));
}

function targetLocator(execution: RpaNodeExecution, selector: string) {
  const frameSelector = execution.node.params.frameSelector;
  const frameSelectors = execution.node.params.frameSelectors;
  if (frameSelector !== undefined && frameSelectors !== undefined) {
    throw nodeError(execution.node, 'frameSelector 与 frameSelectors 不能同时配置');
  }
  if (frameSelectors !== undefined) {
    if (!Array.isArray(frameSelectors) || frameSelectors.length < 1 || frameSelectors.length > 8 ||
      !frameSelectors.every((value) => typeof value === 'string' && value.length > 0)) {
      throw nodeError(execution.node, 'frameSelectors 必须是 1..8 个非空字符串');
    }
    let frame = execution.page.frameLocator(frameSelectors[0]!);
    for (const nested of frameSelectors.slice(1)) frame = frame.frameLocator(nested);
    return frame.locator(selector);
  }
  if (frameSelector === undefined) return execution.page.locator(selector);
  if (typeof frameSelector !== 'string' || frameSelector.length === 0) {
    throw nodeError(execution.node, 'frameSelector 必须是非空字符串');
  }
  // Patchright CSS locator 默认穿透开放 Shadow DOM；Iframe 则必须显式限定 frame。
  return execution.page.frameLocator(frameSelector).locator(selector);
}

function selectorCandidates(execution: RpaNodeExecution): string[] {
  const primary = requiredString(execution, 'selector');
  const additional = execution.node.params.selectors;
  if (additional === undefined) return [primary];
  if (!Array.isArray(additional) || additional.length > 5 || !additional.every((value) =>
    typeof value === 'string' && value.length > 0 && value.length <= 2048)) {
    throw nodeError(execution.node, 'selectors 必须是最多 5 个非空候选定位器');
  }
  return [primary, ...additional.filter((value) => value !== primary)];
}

interface TargetReadiness {
  visible?: boolean;
  enabled?: boolean;
  stable?: boolean;
}

async function resolveTargetLocator(
  execution: RpaNodeExecution,
  readiness: TargetReadiness = {},
): Promise<ReturnType<typeof targetLocator>> {
  const candidates = selectorCandidates(execution);
  const visible = readiness.visible ?? true;
  const enabled = readiness.enabled ?? true;
  const stable = readiness.stable ?? true;
  const timeout = nodeTimeout(execution, optionalNumber(execution, 'timeout', 10000));
  const deadline = Date.now() + timeout;
  while (true) {
    for (const selector of candidates) {
      throwIfCancelled(execution.signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const locator = targetLocator(execution, selector);
      try {
        await locator.waitFor({
          state: visible ? 'visible' : 'attached',
          timeout: Math.max(1, Math.min(500, remaining)),
        });
        if (enabled && !await locator.isEnabled()) continue;
        if (stable) {
          const first = await locator.boundingBox();
          if (!first) continue;
          await abortableDelay(Math.min(32, Math.max(1, deadline - Date.now())), execution.signal);
          const second = await locator.boundingBox();
          if (!second || first.x !== second.x || first.y !== second.y ||
            first.width !== second.width || first.height !== second.height) continue;
        }
        return locator;
      } catch (error) {
        if (isCancellation(error)) throw error;
        // 单个候选失败后立即尝试下一个，不让陈旧首选消耗整个节点超时。
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw nodeError(execution.node, `${candidates.length} 个候选定位器均未找到可用且稳定的元素`);
    }
    await abortableDelay(Math.min(25, remaining), execution.signal);
  }
}

function isCancellation(error: unknown): boolean {
  return error instanceof ShadowEdgeError && error.code === 'E_RPA_CANCELLED';
}

async function navigateCurrentPage(execution: RpaNodeExecution, url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw nodeError(execution.node, 'url 仅允许 http/https');
  }
  const waitUntil = execution.node.params.waitUntil ?? 'domcontentloaded';
  if (waitUntil !== 'load' && waitUntil !== 'domcontentloaded' && waitUntil !== 'networkidle') {
    throw nodeError(execution.node, 'waitUntil 无效');
  }
  await execution.page.goto(url, {
    waitUntil,
    timeout: nodeTimeout(execution, optionalNumber(execution, 'timeout', 15000)),
  });
}

const navigate: RpaNodeExecutor = async (execution) => {
  await navigateCurrentPage(execution, requiredString(execution, 'url'));
};

async function clickTarget(execution: RpaNodeExecution, locator: ReturnType<typeof targetLocator>): Promise<void> {
  const box = await locator.boundingBox();
  if (!box) throw nodeError(execution.node, '元素没有可点击区域');
  const target = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const start = mousePositions.get(execution.page) ?? { x: 0, y: 0 };
  const control = {
    x: (start.x + target.x) / 2 + (execution.random() - 0.5) * 160,
    y: (start.y + target.y) / 2 + (execution.random() - 0.5) * 160,
  };
  for (let step = 1; step <= 16; step += 1) {
    throwIfCancelled(execution.signal);
    const t = step / 16;
    const inverse = 1 - t;
    await execution.page.mouse.move(
      inverse * inverse * start.x + 2 * inverse * t * control.x + t * t * target.x,
      inverse * inverse * start.y + 2 * inverse * t * control.y + t * t * target.y,
    );
    await abortableDelay(8 + Math.floor(execution.random() * 12), execution.signal);
  }
  await execution.page.mouse.click(target.x, target.y);
  mousePositions.set(execution.page, target);
}

const click: RpaNodeExecutor = async (execution) => {
  await clickTarget(execution, await resolveTargetLocator(execution));
};

const type: RpaNodeExecutor = async (execution) => {
  const locator = await resolveTargetLocator(execution);
  const text = requiredString(execution, 'text');
  if (optionalBoolean(execution, 'clear', true)) await locator.fill('');
  for (const character of text) {
    throwIfCancelled(execution.signal);
    await locator.pressSequentially(character, { delay: 0 });
    await abortableDelay(80 + Math.floor(execution.random() * 181), execution.signal);
  }
};

const wait: RpaNodeExecutor = async (execution) => {
  const ms = optionalNumber(execution, 'ms', 1000);
  if (ms > 300000) throw nodeError(execution.node, 'ms 不能超过 300000');
  await abortableDelay(ms, execution.signal);
};

const extract: RpaNodeExecutor = async (execution) => {
  const locator = await resolveTargetLocator(execution, { enabled: false, stable: false });
  const attribute = execution.node.params.attribute;
  if (attribute !== undefined && typeof attribute !== 'string') {
    throw nodeError(execution.node, 'attribute 必须是字符串');
  }
  const value = attribute ? await locator.getAttribute(attribute) : await locator.textContent();
  execution.outputs[requiredString(execution, 'key')] = value;
};

const screenshot: RpaNodeExecutor = async (execution) => {
  const key = artifactKey(execution);
  const path = execution.artifactPath(`${key}.png`);
  await execution.page.screenshot({
    path,
    fullPage: optionalBoolean(execution, 'fullPage', true),
    type: 'png',
  });
  chmodSync(path, 0o600);
  execution.run.artifacts.push({ kind: 'screenshot', uri: path });
};

const select: RpaNodeExecutor = async (execution) => {
  const locator = await resolveTargetLocator(execution);
  const timeout = nodeTimeout(execution, optionalNumber(execution, 'timeout', 10000));
  const values = execution.node.params.values;
  if (values !== undefined) {
    if (execution.node.params.value !== undefined || !Array.isArray(values) || values.length > 100 ||
      !values.every((value) => typeof value === 'string' && value.length <= 10000)) {
      throw nodeError(execution.node, 'values 必须是最多 100 个字符串，且不能与 value 同时配置');
    }
    await locator.selectOption(values, { timeout });
    return;
  }
  await locator.selectOption(requiredString(execution, 'value'), { timeout });
};

const check: RpaNodeExecutor = async (execution) => {
  const locator = await resolveTargetLocator(execution);
  const timeout = nodeTimeout(execution, optionalNumber(execution, 'timeout', 10000));
  await locator.setChecked(optionalBoolean(execution, 'checked', true), { timeout });
};

const MAX_SCRIPT_CODE_LENGTH = 512 * 1024;

/** 对 script 节点的结构化 input 递归做字符串插值，数字/布尔/空值原样保留。 */
function interpolateDeep(value: unknown, execution: RpaNodeExecution): unknown {
  if (typeof value === 'string') return interpolate(value, execution);
  if (Array.isArray(value)) return value.map((item) => interpolateDeep(item, execution));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        interpolateDeep(entryValue, execution),
      ]),
    );
  }
  return value;
}

const script: RpaNodeExecutor = async (execution) => {
  const key = requiredString(execution, 'key');
  const rawCode = requiredString(execution, 'code');
  if (rawCode.length > MAX_SCRIPT_CODE_LENGTH) {
    throw nodeError(execution.node, 'script 节点 code 长度不能超过 512KB');
  }
  // 支持 {{inputs.xxx}} / {{outputs.xxx}} 插值；普通花括号不会被触碰。
  const code = interpolate(rawCode, execution);
  const input = interpolateDeep(execution.node.params.input ?? null, execution);
  // IIFE 包装：用户代码拥有独立函数作用域，可自由声明 input/document 等同名变量，
  // 不会与注入参数冲突；new Function 无 Node 侧闭包，可被 Playwright 安全序列化注入页面主世界。
  const fn = new Function(
    'input',
    `"use strict";\nreturn (async function () {\n${code}\n})();`,
  ) as (arg: unknown) => unknown | Promise<unknown>;
  const result = await execution.page.evaluate(fn, input);
  execution.outputs[key] =
    result === null || result === undefined
      ? null
      : typeof result === 'string'
        ? result
        : JSON.stringify(result);
};

const upload: RpaNodeExecutor = async (execution) => {
  const locator = await resolveTargetLocator(execution, { visible: false, enabled: false, stable: false });
  await locator.setInputFiles(resolveUploadFiles(execution), {
    timeout: nodeTimeout(execution, optionalNumber(execution, 'timeout', 10000)),
  });
};

function resolveUploadFiles(execution: RpaNodeExecution): string | string[] {
  const pathsInput = execution.node.params.pathsInput;
  if (pathsInput !== undefined) {
    if (typeof pathsInput !== 'string' || pathsInput.length === 0) {
      throw nodeError(execution.node, 'pathsInput 必须是非空字符串');
    }
    return validateUploadPaths(
      execution,
      execution.inputs[pathsInput],
      `inputs.${pathsInput}`,
    );
  }

  const paths = execution.node.params.paths;
  if (paths !== undefined) {
    if (!Array.isArray(paths)) {
      throw nodeError(execution.node, 'paths 必须是字符串数组');
    }
    const interpolated = paths.map((value) => {
      if (typeof value !== 'string' || value.length === 0) {
        throw nodeError(execution.node, 'paths 必须是非空字符串数组');
      }
      return interpolate(value, execution);
    });
    return validateUploadPaths(execution, interpolated, 'paths');
  }

  return requiredString(execution, 'path');
}

function validateUploadPaths(
  execution: RpaNodeExecution,
  value: unknown,
  source: string,
): string[] {
  if (!Array.isArray(value) || value.length === 0 ||
    !value.every((path) => typeof path === 'string' && path.length > 0)) {
    throw nodeError(execution.node, `${source} 必须是非空字符串数组`);
  }
  return [...value];
}

function artifactKey(execution: RpaNodeExecution): string {
  const key = requiredString(execution, 'key');
  if (!/^[\w-]+$/.test(key)) throw nodeError(execution.node, 'key 只能包含字母、数字、下划线和连字符');
  return key;
}

const download: RpaNodeExecutor = async (execution) => {
  const timeout = nodeTimeout(execution, optionalNumber(execution, 'timeout', 30000));
  const key = artifactKey(execution);
  await execution.withArtifactDownloads(async () => {
    const [file] = await Promise.all([
      execution.page.waitForEvent('download', { timeout }),
      clickTarget(execution, await resolveTargetLocator(execution)),
    ]);
    const suggested = file.suggestedFilename();
    const safeName = suggested.replace(/[^\w.-]/g, '_').replace(/^\.+/, '').slice(-120) || 'download.bin';
    const path = execution.artifactPath(`${key}-${safeName}`);
    await file.saveAs(path);
    chmodSync(path, 0o600);
    execution.outputs[key] = suggested;
    execution.run.artifacts.push({ kind: 'download', uri: path });
  });
};

const newTab: RpaNodeExecutor = async (execution) => {
  execution.page = await execution.createPage();
  const rawUrl = execution.node.params.url;
  if (rawUrl === undefined) return;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) throw nodeError(execution.node, 'url 必须是非空字符串');
  await navigateCurrentPage(execution, interpolate(rawUrl, execution));
};

const switchTab: RpaNodeExecutor = async (execution) => {
  const index = execution.node.params.index;
  const rawUrlIncludes = execution.node.params.urlIncludes;
  const urlPatterns =
    typeof rawUrlIncludes === 'string' && rawUrlIncludes.trim().length > 0
      ? [rawUrlIncludes.trim().toLowerCase()]
      : Array.isArray(rawUrlIncludes)
        ? rawUrlIncludes
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim().toLowerCase())
        : [];
  const hasIndex = typeof index === 'number' && Number.isInteger(index) && index >= 0;
  if (!hasIndex && urlPatterns.length === 0) {
    throw nodeError(execution.node, 'index 必须是非负整数，或提供非空的 urlIncludes');
  }
  const timeout = optionalNumber(execution, 'timeout', 0);
  if (timeout > 30000) throw nodeError(execution.node, 'timeout 不能超过 30000');
  const waitMs = nodeTimeout(execution, timeout);
  const deadline = Date.now() + waitMs;
  while (true) {
    throwIfCancelled(execution.signal);
    const pages = execution.listPages();
    let selected = hasIndex ? pages[index] : undefined;
    if (!selected && urlPatterns.length > 0) {
      for (const pattern of urlPatterns) {
        for (let i = pages.length - 1; i >= 0; i -= 1) {
          const candidate = pages[i];
          if (candidate && candidate.url().toLowerCase().includes(pattern)) {
            selected = candidate;
            break;
          }
        }
        if (selected) break;
      }
    }
    if (selected) {
      await selected.bringToFront();
      execution.page = selected;
      return;
    }
    if (Date.now() >= deadline || timeout === 0) {
      throw nodeError(
        execution.node,
        hasIndex
          ? `标签页索引 ${index} 不存在，当前共 ${pages.length} 页`
          : `未找到匹配 URL(${urlPatterns.join(', ')}) 的标签页，当前共 ${pages.length} 页`,
      );
    }
    await abortableDelay(Math.min(50, deadline - Date.now()), execution.signal);
  }
};

const closeTab: RpaNodeExecutor = async (execution) => {
  const index = execution.node.params.index;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
    throw nodeError(execution.node, 'index 必须是非负整数');
  }
  const pages = execution.listPages();
  const selected = pages[index];
  if (!selected) throw nodeError(execution.node, `标签页索引 ${index} 不存在，当前共 ${pages.length} 页`);
  const closingCurrent = selected === execution.page;
  await selected.close();
  if (closingCurrent) {
    const remaining = execution.listPages();
    const fallback = remaining[Math.min(index, remaining.length - 1)];
    if (fallback) {
      await fallback.bringToFront();
      execution.page = fallback;
    }
  }
};

const http: RpaNodeExecutor = async (execution) => {
  const rawUrl = requiredString(execution, 'url');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw nodeError(execution.node, 'url 不是有效地址');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
    throw nodeError(execution.node, 'http 节点仅允许访问本机回环地址');
  }
  if (parsed.protocol !== 'http:') {
    throw nodeError(execution.node, '本机许可闸门仅允许 http://127.0.0.1');
  }

  const method = execution.node.params.method ?? 'POST';
  if (typeof method !== 'string' || !['GET', 'POST'].includes(method.toUpperCase())) {
    throw nodeError(execution.node, 'method 仅支持 GET/POST');
  }
  const headers: Record<string, string> = {};
  const rawHeaders = execution.node.params.headers;
  if (rawHeaders !== undefined) {
    if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      throw nodeError(execution.node, 'headers 必须是对象');
    }
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (typeof value !== 'string') {
        throw nodeError(execution.node, `headers.${key} 必须是字符串`);
      }
      headers[key] = interpolate(value, execution);
    }
  }
  const bodyParam = execution.node.params.body;
  if (bodyParam !== undefined && typeof bodyParam !== 'string') {
    throw nodeError(execution.node, 'body 必须是字符串');
  }
  const body = typeof bodyParam === 'string'
    ? interpolate(bodyParam, execution)
    : undefined;
  const requestedTimeout = optionalNumber(execution, 'timeout', 30_000);
  if (requestedTimeout > 120_000) {
    throw nodeError(execution.node, 'timeout 不能超过 120000ms');
  }
  const timeoutMs = nodeTimeout(execution, requestedTimeout);
  const expected = execution.node.params.expectedStatuses;
  const expectedStatuses = Array.isArray(expected) && expected.length > 0
    ? expected.filter((value): value is number => typeof value === 'number')
    : [];
  if (Array.isArray(expected) && expectedStatuses.length !== expected.length) {
    throw nodeError(execution.node, 'expectedStatuses 必须是数字数组');
  }

  const controller = new AbortController();
  const onCancel = () => controller.abort();
  execution.signal.addEventListener('abort', onCancel, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(parsed, {
      method: method.toUpperCase(),
      headers,
      body: method.toUpperCase() === 'GET' ? undefined : body,
      redirect: 'error',
      signal: controller.signal,
    });
    let responseText = '';
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      while (total < 64 * 1024) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        responseText += decoder.decode(value, { stream: true });
      }
      await reader.cancel().catch(() => undefined);
    } else {
      responseText = await response.text();
    }
    const validStatus = expectedStatuses.length > 0
      ? expectedStatuses.includes(response.status)
      : response.status >= 200 && response.status < 300;
    if (!validStatus) {
      throw nodeError(
        execution.node,
        `本机 HTTP 闸门返回 ${response.status}: ${responseText.slice(0, 300)}`,
      );
    }
    const outputKey = execution.node.params.outputKey;
    if (outputKey !== undefined) {
      if (typeof outputKey !== 'string' || !outputKey) {
        throw nodeError(execution.node, 'outputKey 必须是非空字符串');
      }
      execution.outputs[outputKey] = responseText.slice(0, 4000);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`节点 ${execution.node.id}:`)) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw nodeError(execution.node, '本机 HTTP 闸门超时或已取消');
    }
    throw nodeError(
      execution.node,
      `本机 HTTP 闸门不可用: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
    execution.signal.removeEventListener('abort', onCancel);
  }
};

export const nodeExecutors: ReadonlyMap<RpaNodeKind, RpaNodeExecutor> = new Map([
  ['navigate', navigate],
  ['click', click],
  ['type', type],
  ['wait', wait],
  ['extract', extract],
  ['screenshot', screenshot],
  ['select', select],
  ['check', check],
  ['script', script],
  ['upload', upload],
  ['download', download],
  ['newTab', newTab],
  ['switchTab', switchTab],
  ['closeTab', closeTab],
  ['http', http],
]);
