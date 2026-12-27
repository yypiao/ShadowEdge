#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# 传 --electron 时才回退旧 Electron 壳（restart.sh）
if [[ "${1:-}" == "--electron" ]]; then
  shift
  exec "$ROOT_DIR/restart.sh" "$@"
fi

BUILD_FIRST=1
if [[ "${1:-}" == "--no-build" ]]; then
  BUILD_FIRST=0
  shift
fi

if command -v pnpm >/dev/null 2>&1; then
  PNPM=(pnpm)
elif command -v corepack >/dev/null 2>&1; then
  PNPM=(corepack pnpm)
else
  echo "[JueJie] 错误：未找到 pnpm 或 corepack" >&2
  exit 1
fi

export SHADOWEDGE_CONSOLE_URL="${SHADOWEDGE_CONSOLE_URL:-https://b.lankun.xyz/}"

# 关闭旧的 JueJie 主控浏览器与守护进程，并清理扩展 Service Worker 字节码缓存，确保加载最新 manifest.json / background.js
pkill -f "\.juejie-console-app/JueJie\.app/Contents/MacOS/Chromium" 2>/dev/null || true
sleep 0.5
rm -rf "$HOME/Library/Application Support/@shadowedge/desktop/console-browser/Default/Service Worker" 2>/dev/null || true

cd "$ROOT_DIR"
"${PNPM[@]}" --filter @shadowedge/daemon exec node dist/cli.js stop-daemon >/dev/null 2>&1 || true

if (( BUILD_FIRST )); then
  echo "[JueJie] 构建新版钧界守护进程与内核桥接…"
  "${PNPM[@]}" build:daemon
fi

echo "[JueJie] 启动新版钧界浏览器 (${SHADOWEDGE_CONSOLE_URL})…"
exec "${PNPM[@]}" --filter @shadowedge/daemon console "$@"
