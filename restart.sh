#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$ROOT_DIR/apps/desktop"
PID_FILE="$ROOT_DIR/data/desktop/electron.pid"
LOG_FILE="$ROOT_DIR/data/logs/electron.log"
DEFAULT_KERNEL="/Volumes/ChromiumBuild/chromium/src/out/ShadowEdge/Chromium.app/Contents/MacOS/Chromium"
LOCAL_KERNEL="$DESKTOP_DIR/build/kernel/Chromium.app/Contents/MacOS/Chromium"

BUILD_FIRST=1
FOREGROUND=0
STOP_EXISTING=1
ALLOW_PATCHRIGHT=0
ELECTRON_ARGS=()

PROFILE_DIRS=(
  "$HOME/Library/Application Support/@shadowedge/desktop/profiles"
  "$HOME/Library/Application Support/ShadowEdge/profiles"
  "$ROOT_DIR/profiles"
  "$ROOT_DIR/data/profiles"
)

log() {
  printf '[ShadowEdge] %s\n' "$*"
}

fail() {
  printf '[ShadowEdge] 错误：%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
用法：
  ./start.sh                 默认构建，并关闭旧 Electron / Chromium 后重启
  ./start.sh --no-build      跳过构建，直接重启
  ./start.sh --foreground    以前台方式运行，关闭终端时一并退出
  ./start.sh --no-stop       不关闭现有实例，直接请求启动
  ./start.sh --allow-patchright
                             找不到定制内核时允许按桌面端配置回退到普通 Chrome
  ./start.sh -- --user-data-dir=/path  将 -- 后的参数传给 Electron
  ./start.sh --help          查看帮助

其他参数：
  ./restart.sh               与 ./start.sh 相同
USAGE
}

while (( $# > 0 )); do
  case "$1" in
    --no-build)
      BUILD_FIRST=0
      shift
      ;;
    -f|--foreground)
      FOREGROUND=1
      shift
      ;;
    --no-stop)
      STOP_EXISTING=0
      shift
      ;;
    --allow-patchright)
      ALLOW_PATCHRIGHT=1
      shift
      ;;
    --)
      shift
      while (( $# > 0 )); do
        ELECTRON_ARGS+=("$1")
        shift
      done
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
done

command -v node >/dev/null 2>&1 || fail "未找到 Node.js，请先安装 Node.js 22+"

if (( BUILD_FIRST )); then
  if command -v pnpm >/dev/null 2>&1; then
    PNPM=(pnpm)
  elif command -v corepack >/dev/null 2>&1; then
    PNPM=(corepack pnpm)
  else
    fail "未找到 pnpm 或 corepack，请先执行 corepack enable"
  fi

  # 先构建再关闭旧实例；构建失败时保留当前可用的浏览器。
  log "构建 packages 和桌面端…"
  (cd "$ROOT_DIR" && "${PNPM[@]}" build)
  (cd "$ROOT_DIR" && "${PNPM[@]}" --filter @shadowedge/desktop build)
fi

[[ -f "$DESKTOP_DIR/dist/main/index.js" ]] \
  || fail "缺少桌面端构建产物，请执行 ./start.sh（或先运行 pnpm --filter @shadowedge/desktop build）"

if [[ -n "${SHADOWEDGE_KERNEL_EXECUTABLE:-}" ]]; then
  [[ -x "$SHADOWEDGE_KERNEL_EXECUTABLE" ]] \
    || fail "SHADOWEDGE_KERNEL_EXECUTABLE 不可执行：$SHADOWEDGE_KERNEL_EXECUTABLE"
elif [[ -x "$DEFAULT_KERNEL" ]]; then
  # 外置构建盘可用时优先使用最新编译结果。
  export SHADOWEDGE_KERNEL_EXECUTABLE="$DEFAULT_KERNEL"
elif [[ -x "$LOCAL_KERNEL" ]]; then
  # 构建盘未挂载时使用仓库内最近一次同步的定制内核，避免静默退回普通 Chrome。
  export SHADOWEDGE_KERNEL_EXECUTABLE="$LOCAL_KERNEL"
elif (( ALLOW_PATCHRIGHT )); then
  log "警告：未找到定制内核，将按桌面端运行时配置决定是否回退普通 Chrome。"
else
  fail "未找到 ShadowEdge 定制内核。请挂载构建盘，或将内核复制到 $LOCAL_KERNEL；如确需普通 Chrome，请加 --allow-patchright。"
fi

if [[ -n "${SHADOWEDGE_KERNEL_EXECUTABLE:-}" ]]; then
  log "使用定制内核：$SHADOWEDGE_KERNEL_EXECUTABLE"
fi

if ! ELECTRON_BIN="$(cd "$DESKTOP_DIR" && node -p "require('electron')")"; then
  fail "无法定位 Electron，请先在项目根目录执行 pnpm install"
fi
[[ -x "$ELECTRON_BIN" ]] || fail "Electron 不可执行：$ELECTRON_BIN"

is_alive() {
  kill -0 "$1" 2>/dev/null
}

ELECTRON_PIDS=()
BROWSER_PIDS=()
RELATED_PIDS=()

process_cwd() {
  local pid=$1
  if command -v lsof >/dev/null 2>&1; then
    lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1
  fi
}

scan_processes() {
  local pid ppid command dir matched cwd is_electron
  while read -r pid ppid command; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue

    is_electron=0
    if [[ "$command" == *"/Electron.app/Contents/MacOS/Electron"* ]]; then
      if [[ "$command" == *"$DESKTOP_DIR"* ]]; then
        is_electron=1
      else
        # 从 apps/desktop 以 "." 启动时，命令行不含绝对路径，只能核对 cwd。
        cwd="$(process_cwd "$pid")"
        [[ "$cwd" == "$DESKTOP_DIR" ]] && is_electron=1
      fi
    fi
    if (( is_electron )); then
      ELECTRON_PIDS+=("$pid")
      RELATED_PIDS+=("$pid")
    fi

    # --shadowedge-window-label 是业务 Chromium 的特有参数；同时兼容旧目录和孤儿进程。
    if [[ "$command" == *"/Chromium.app/Contents/MacOS/Chromium"* ]]; then
      matched=0
      if [[ "$command" == *"--shadowedge-window-label="* ]]; then
        matched=1
      else
        for dir in "${PROFILE_DIRS[@]}"; do
          if [[ "$command" == *"$dir/"* ]]; then
            matched=1
            break
          fi
        done
      fi
      if (( matched )); then
        BROWSER_PIDS+=("$pid")
        RELATED_PIDS+=("$pid")
      fi
    fi
  done < <(ps -axo pid=,ppid=,command=)
}

collect_descendants() {
  local parent=$1 child
  while read -r child; do
    [[ "$child" =~ ^[0-9]+$ ]] || continue
    RELATED_PIDS+=("$child")
    collect_descendants "$child"
  done < <(pgrep -P "$parent" 2>/dev/null || true)
}

stop_existing() {
  local pid i alive

  scan_processes
  if (( ${#ELECTRON_PIDS[@]} > 0 )); then
    for pid in "${ELECTRON_PIDS[@]}"; do
      collect_descendants "$pid"
    done
  fi

  if (( ${#ELECTRON_PIDS[@]} == 0 && ${#BROWSER_PIDS[@]} == 0 )); then
    rm -f "$PID_FILE"
    return
  fi

  log "关闭旧实例：Electron ${#ELECTRON_PIDS[@]} 个，Chromium ${#BROWSER_PIDS[@]} 个"

  # 先让主进程和浏览器根进程优雅退出；子进程会随浏览器树一起结束。
  if (( ${#ELECTRON_PIDS[@]} > 0 )); then
    for pid in "${ELECTRON_PIDS[@]}"; do
      kill -TERM "$pid" 2>/dev/null || true
    done
  fi
  if (( ${#BROWSER_PIDS[@]} > 0 )); then
    for pid in "${BROWSER_PIDS[@]}"; do
      kill -TERM "$pid" 2>/dev/null || true
    done
  fi

  for (( i = 0; i < 150; i++ )); do
    alive=0
    for pid in "${RELATED_PIDS[@]}"; do
      if is_alive "$pid"; then
        alive=1
        break
      fi
    done
    (( alive == 0 )) && break
    sleep 0.1
  done

  for pid in "${RELATED_PIDS[@]}"; do
    if is_alive "$pid"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done

  rm -f "$PID_FILE"
  sleep 0.5
}

if (( STOP_EXISTING )); then
  stop_existing
fi

export NODE_ENV=production

LAUNCH_ARGS=(.)
if (( ${#ELECTRON_ARGS[@]} > 0 )); then
  LAUNCH_ARGS+=("${ELECTRON_ARGS[@]}")
fi

if (( FOREGROUND )); then
  log "前台启动 Electron（PID $$）"
  cd "$DESKTOP_DIR"
  exec "$ELECTRON_BIN" "${LAUNCH_ARGS[@]}"
fi

mkdir -p "$(dirname "$PID_FILE")" "$(dirname "$LOG_FILE")"
printf '\n--- %s restart ---\n' "$(date '+%Y-%m-%d %H:%M:%S')" >>"$LOG_FILE"
cd "$DESKTOP_DIR"

# Node 的 detached + unref 会建立新会话，避免终端或 AI 宿主退出时带走 Electron。
if ! ELECTRON_PID="$(node -e '
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const [electronBin, logFile, pidFile, ...args] = process.argv.slice(1);
const fd = fs.openSync(logFile, "a");
const child = spawn(electronBin, args, {
  detached: true,
  stdio: ["ignore", fd, fd],
  env: process.env,
});
fs.closeSync(fd);
child.once("error", (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
child.once("spawn", () => {
  fs.writeFileSync(pidFile, `${child.pid}\n`);
  process.stdout.write(String(child.pid));
  child.unref();
});
' "$ELECTRON_BIN" "$LOG_FILE" "$PID_FILE" "${LAUNCH_ARGS[@]}")"; then
  fail "无法启动 Electron，日志：$LOG_FILE"
fi
[[ "$ELECTRON_PID" =~ ^[0-9]+$ ]] || fail "未取得 Electron PID"

sleep 2
if ! is_alive "$ELECTRON_PID"; then
  rm -f "$PID_FILE"
  tail -n 40 "$LOG_FILE" >&2 || true
  fail "Electron 启动后退出，完整日志：$LOG_FILE"
fi

log "Electron 已后台启动（PID ${ELECTRON_PID}）"
log "日志：$LOG_FILE"
log "在客户端环境列表中点击“启动”即可重新打开浏览器。"
