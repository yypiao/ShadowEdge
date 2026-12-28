#!/usr/bin/env bash
# ==============================================================================
# 钧界 JueJie (ShadowEdge) 统一启动脚本
#
# 用法:
#   ./start.sh                                启动新版钧界浏览器（守护进程 + 品牌化 Chromium，直连 https://b.lankun.xyz/）
#   ./start.sh --no-build                     跳过构建，快速启动新版钧界浏览器
#   ./start.sh dev                            一键本地全栈开发：启动 Go 后端 (:18787) + Web 前端 (:5178) + 自动弹出客户端窗口（跳过重复构建）
#   ./start.sh dev --build                    本地全栈开发并在拉起客户端前重新构建守护进程
#   ./start.sh dev --no-client                仅后台启动本地前后端，不弹客户端窗口
#   ./start.sh dev --web-only [--api URL]     仅启动本地 Web 前端 (:5178) + 客户端，可指定远端后端 URL
#   ./start.sh stop                           停止本地全栈服务（Go 后端 + Web 控制台 + 守护进程 + 主控浏览器）
#   ./start.sh --electron                     回退启动旧版 Electron 壳（restart.sh）
#
# 多机共享开发库（路线 B，推荐）:
#   在任意开发机创建 .env.dev（已被 .gitignore 忽略），将 DATABASE_URL 指向共享开发库（如 macmini3:3306/shadowedge_dev）。
#   为防止误连生产库，dev 模式默认拒绝连接 macmini2 / 100.71.28.88（除非显式传入 ALLOW_PROD_DB=1）。
# ==============================================================================
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$ROOT_DIR/data/logs"
PID_DIR="$ROOT_DIR/data/pids"
SERVER_PORT="${SHADOWEDGE_SERVER_PORT:-18787}"
WEB_PORT="${SHADOWEDGE_WEB_PORT:-5178}"
LANKUN_WEB_PORT="${LANKUN_WEB_PORT:-5180}"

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

# 全栈本地开发模式：默认启动本地前后端并自动弹出客户端窗口（.env.dev 优先，回退 .env）
if [[ "${1:-}" == "dev" ]]; then
  shift
  WEB_ONLY=0
  LAUNCH_CLIENT=1
  CLIENT_BUILD=0
  CUSTOM_API_URL="${DEV_API_BASE_URL:-}"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --web-only)
        WEB_ONLY=1
        shift
        ;;
      --client)
        LAUNCH_CLIENT=1
        shift
        ;;
      --no-client)
        LAUNCH_CLIENT=0
        shift
        ;;
      --build)
        CLIENT_BUILD=1
        shift
        ;;
      --no-build)
        CLIENT_BUILD=0
        shift
        ;;
      --api)
        CUSTOM_API_URL="${2:-}"
        shift 2
        ;;
      --api=*)
        CUSTOM_API_URL="${1#--api=}"
        shift
        ;;
      *)
        echo "[JueJie] 未知 dev 参数：$1" >&2
        exit 1
        ;;
    esac
  done

  stop_all
  mkdir -p "$LOG_DIR" "$PID_DIR"

  ENV_FILE=""
  if [[ -f "$ROOT_DIR/.env.dev" ]]; then
    ENV_FILE="$ROOT_DIR/.env.dev"
  elif [[ -f "$ROOT_DIR/.env" ]]; then
    ENV_FILE="$ROOT_DIR/.env"
  fi
  if [[ -n "$ENV_FILE" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
    echo "[JueJie] 已加载环境配置: $(basename "$ENV_FILE")"
  fi

  SERVER_PID=""
  if (( ! WEB_ONLY )); then
    # 生产库防误连保护：macmini2 (100.71.28.88) 为生产数据库，dev 模式默认拦截
    if [[ "${ALLOW_PROD_DB:-0}" != "1" ]] && [[ "${DATABASE_URL:-}" == *"@macmini2"* || "${DATABASE_URL:-}" == *"@100.71.28.88"* ]]; then
      echo "[JueJie] 已拦截：DATABASE_URL 指向生产库 macmini2 (100.71.28.88)！" >&2
      echo "[JueJie] 请在 .env.dev 中指向共享开发库（例如 macmini3:3306/shadowedge_dev），或显式设置 ALLOW_PROD_DB=1。" >&2
      exit 1
    fi

    # 若本机存在独立的开发库 data/mysql-dev 且指向 :13306，未监听时自动拉起（不触碰 3306 集群实例）
    DEV_MYSQL_BIN="/opt/homebrew/opt/mysql@8.4/bin/mysqld"
    DEV_MYSQL_DIR="$ROOT_DIR/data/mysql-dev"
    if [[ -x "$DEV_MYSQL_BIN" && -d "$DEV_MYSQL_DIR/mysql" ]] && [[ "${DATABASE_URL:-}" == *":13306/"* ]]; then
      if ! lsof -nP -iTCP:13306 -sTCP:LISTEN >/dev/null 2>&1; then
        echo "[JueJie] 自动启动本机共享开发库 mysql-dev (:13306)…"
        nohup "$DEV_MYSQL_BIN" \
          --no-defaults \
          --datadir="$DEV_MYSQL_DIR" \
          --port=13306 \
          --bind-address=0.0.0.0 \
          --mysqlx=OFF \
          --socket="$DEV_MYSQL_DIR/mysql.sock" \
          --pid-file="$PID_DIR/mysql-dev.pid" \
          --log-error="$LOG_DIR/mysql-dev.log" \
          >/dev/null 2>&1 &
        for _ in $(seq 1 30); do
          if lsof -nP -iTCP:13306 -sTCP:LISTEN >/dev/null 2>&1; then
            break
          fi
          sleep 0.5
        done
      fi
    fi

    export CORS_ORIGIN="${CORS_ORIGIN:-http://127.0.0.1:${WEB_PORT},http://localhost:${WEB_PORT},http://127.0.0.1:${LANKUN_WEB_PORT},http://localhost:${LANKUN_WEB_PORT}}"
    echo "[JueJie] 启动 Go 云控后端 (:$SERVER_PORT)…"
    (cd "$ROOT_DIR/apps/server" && PORT="$SERVER_PORT" nohup go run ./cmd/shadowedge-server >"$LOG_DIR/server-dev.log" 2>&1 & echo $! >"$PID_DIR/server.pid")
    SERVER_PID="$(cat "$PID_DIR/server.pid" 2>/dev/null || true)"
  fi

  echo "[JueJie] 启动 Web 控制台前端 (:$WEB_PORT)…"
  (cd "$ROOT_DIR/apps/web" && nohup "${PNPM[@]}" dev --host 127.0.0.1 --port "$WEB_PORT" >"$LOG_DIR/web-dev.log" 2>&1 & echo $! >"$PID_DIR/web.pid")

  WEB_READY=0
  for _ in $(seq 1 30); do
    if lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      WEB_READY=1
      break
    fi
    sleep 0.5
  done

  if (( ! WEB_READY )); then
    echo "[JueJie] 错误：Web 控制台前端 (:$WEB_PORT) 启动失败，最近日志：" >&2
    tail -n 20 "$LOG_DIR/web-dev.log" >&2 || true
    exit 1
  fi

  if (( ! WEB_ONLY )); then
    SERVER_READY=0
    for _ in $(seq 1 40); do
      if lsof -nP -iTCP:"$SERVER_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
        SERVER_READY=1
        break
      fi
      if [[ -n "$SERVER_PID" ]] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
        break
      fi
      sleep 0.5
    done

    if (( ! SERVER_READY )); then
      echo "[JueJie] 警告：Web 前端已启动 (http://127.0.0.1:$WEB_PORT/)，但 Go 后端 (:$SERVER_PORT) 启动失败：" >&2
      tail -n 20 "$LOG_DIR/server-dev.log" >&2 || true
      echo "[JueJie] 排查提示：请确认 .env.dev / .env 中 DATABASE_URL 指向的共享开发库（如 macmini3:3306/shadowedge_dev）可用；若只需看前端，可运行 ./start.sh dev --web-only" >&2
      exit 1
    fi
  fi

  EFFECTIVE_API_URL="$CUSTOM_API_URL"
  if [[ -z "$EFFECTIVE_API_URL" && "$WEB_ONLY" -eq 0 ]]; then
    EFFECTIVE_API_URL="http://127.0.0.1:$SERVER_PORT"
  fi
  if [[ -n "$EFFECTIVE_API_URL" ]]; then
    ENCODED_API_URL="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$EFFECTIVE_API_URL")"
    STANDALONE_WEB_URL="http://127.0.0.1:$WEB_PORT/?apiBaseUrl=$ENCODED_API_URL"
  else
    STANDALONE_WEB_URL="http://127.0.0.1:$WEB_PORT/"
  fi

  # 若本机蓝鲲统一工作台 (:5180) 正在运行，客户端默认打开蓝鲲工作台（内嵌 :5178 子应用与 :18787 API）
  if lsof -nP -iTCP:"$LANKUN_WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    DEV_CONSOLE_URL="http://127.0.0.1:$LANKUN_WEB_PORT/"
  else
    DEV_CONSOLE_URL="$STANDALONE_WEB_URL"
  fi

  if (( WEB_ONLY )); then
    echo "[JueJie] 本地 Web 前端已启动（未启动本地后端）："
  else
    echo "[JueJie] 本地前后端已启动："
    echo "  Go API     : http://127.0.0.1:$SERVER_PORT"
  fi
  if [[ "$DEV_CONSOLE_URL" == "http://127.0.0.1:$LANKUN_WEB_PORT/" ]]; then
    echo "  蓝鲲工作台 : $DEV_CONSOLE_URL (已内嵌本地 :$WEB_PORT)"
    echo "  独立子应用 : $STANDALONE_WEB_URL"
  else
    echo "  Web 控制台 : $DEV_CONSOLE_URL"
    echo "  提示       : 如需蓝鲲侧边栏工作台，请先启动 lankun/apps/lankun/web (:$LANKUN_WEB_PORT)"
  fi
  echo "  日志目录   : $LOG_DIR"
  echo "  停止服务   : ./start.sh stop"

  if (( LAUNCH_CLIENT )); then
    export SHADOWEDGE_CONSOLE_URL="$DEV_CONSOLE_URL"
    rm -rf "$HOME/Library/Application Support/@shadowedge/desktop/console-browser/Default/Service Worker" 2>/dev/null || true
    cd "$ROOT_DIR"
    if (( CLIENT_BUILD )) || [[ ! -f "$ROOT_DIR/apps/daemon/dist/cli.js" ]]; then
      echo "[JueJie] 构建新版钧界守护进程与内核桥接…"
      "${PNPM[@]}" build:daemon
    fi
    echo "[JueJie] 启动桌面客户端指向本地前端 ($SHADOWEDGE_CONSOLE_URL)…"
    exec "${PNPM[@]}" --filter @shadowedge/daemon console
  fi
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
