#!/usr/bin/env bash
# ==============================================================================
# 钧界 JueJie (ShadowEdge) 统一启动脚本
#
# 用法:
#   ./start.sh              启动新版钧界浏览器（守护进程 + 品牌化 Chromium，直连 https://b.lankun.xyz/）
#   ./start.sh --no-build   跳过构建，快速启动新版钧界浏览器
#   ./start.sh dev          全栈前后端本地开发：同时启动 Go 云控后端 (:18787) + Web 控制台 (:5178)
#   ./start.sh stop         停止本地全栈服务（Go 后端 + Web 控制台 + 守护进程 + 主控浏览器）
#   ./start.sh --electron   回退启动旧版 Electron 壳（restart.sh）
# ==============================================================================
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$ROOT_DIR/data/logs"
PID_DIR="$ROOT_DIR/data/pids"
SERVER_PORT="${SHADOWEDGE_SERVER_PORT:-18787}"
WEB_PORT="${SHADOWEDGE_WEB_PORT:-5178}"

# 传 --electron 时才回退旧 Electron 壳（restart.sh）
if [[ "${1:-}" == "--electron" ]]; then
  shift
  exec "$ROOT_DIR/restart.sh" "$@"
fi

if command -v pnpm >/dev/null 2>&1; then
  PNPM=(pnpm)
elif command -v corepack >/dev/null 2>&1; then
  PNPM=(corepack pnpm)
else
  echo "[JueJie] 错误：未找到 pnpm 或 corepack" >&2
  exit 1
fi

stop_all() {
  mkdir -p "$PID_DIR"
  for name in server web; do
    if [[ -f "$PID_DIR/$name.pid" ]]; then
      pid="$(cat "$PID_DIR/$name.pid" 2>/dev/null || true)"
      [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true
      rm -f "$PID_DIR/$name.pid"
    fi
  done
  lsof -ti :"$SERVER_PORT" -sTCP:LISTEN 2>/dev/null | xargs -r kill 2>/dev/null || true
  lsof -ti :"$WEB_PORT" -sTCP:LISTEN 2>/dev/null | xargs -r kill 2>/dev/null || true
  pkill -f "\.juejie-console-app/JueJie\.app/Contents/MacOS/Chromium" 2>/dev/null || true
  (cd "$ROOT_DIR" && "${PNPM[@]}" --filter @shadowedge/daemon exec node dist/cli.js stop-daemon >/dev/null 2>&1) || true
}

if [[ "${1:-}" == "stop" ]]; then
  stop_all
  echo "[JueJie] 所有本地服务已停止。"
  exit 0
fi

# 全栈本地开发模式：同时启动 Go 后端 (:18787) + Web 前端 (:5178)
if [[ "${1:-}" == "dev" ]]; then
  stop_all
  mkdir -p "$LOG_DIR" "$PID_DIR"
  if [[ -f "$ROOT_DIR/.env" ]]; then
    set -a
    # shellcheck disable=SC1091
    source "$ROOT_DIR/.env"
    set +a
  fi

  echo "[JueJie] 启动 Go 云控后端 (:$SERVER_PORT)…"
  (cd "$ROOT_DIR/apps/server" && PORT="$SERVER_PORT" nohup go run ./cmd/shadowedge-server >"$LOG_DIR/server-dev.log" 2>&1 & echo $! >"$PID_DIR/server.pid")

  echo "[JueJie] 启动 Web 控制台前端 (:$WEB_PORT)…"
  (cd "$ROOT_DIR/apps/web" && nohup "${PNPM[@]}" dev --host 127.0.0.1 --port "$WEB_PORT" >"$LOG_DIR/web-dev.log" 2>&1 & echo $! >"$PID_DIR/web.pid")

  for _ in $(seq 1 30); do
    if lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done

  echo "[JueJie] 本地前后端已启动："
  echo "  Web 控制台 : http://127.0.0.1:$WEB_PORT/?apiBaseUrl=http%3A%2F%2F127.0.0.1%3A$SERVER_PORT"
  echo "  Go API     : http://127.0.0.1:$SERVER_PORT"
  echo "  日志目录   : $LOG_DIR"
  echo "  停止服务   : ./start.sh stop"
  exit 0
fi

BUILD_FIRST=1
if [[ "${1:-}" == "--no-build" ]]; then
  BUILD_FIRST=0
  shift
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
