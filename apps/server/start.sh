#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# 脚本位于 apps/server，仓库根目录仍用于读取根目录 .env、.env.example 和 data/。
ROOT_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
cd "$ROOT_DIR"

ENV_FILE="$ROOT_DIR/.env"
RUNTIME_DIR="$ROOT_DIR/data/server"
PID_FILE="$RUNTIME_DIR/server.pid"
LOG_FILE="$RUNTIME_DIR/server.log"
SERVER_ENTRY="$ROOT_DIR/apps/server/dist/shadowedge-server"
LAUNCHD_LABEL="com.shadowedge.server"
LAUNCHD_PLIST="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"

log() {
  printf '[ShadowEdge] %s\n' "$*"
}

fail() {
  printf '[ShadowEdge] 错误：%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
用法：
  ./apps/server/start.sh install   安装 Go 并生成 .env
  ./apps/server/start.sh           构建、部署并启动 Go 服务器
  ./apps/server/start.sh stop      停止服务器
  ./apps/server/start.sh status    查看服务器状态
  ./apps/server/start.sh logs      持续查看服务器日志

首次使用：
  1. ./apps/server/start.sh install
  2. 编辑 .env，填写 DATABASE_URL；需要邮件功能时填写 SMTP_URL
  3. ./apps/server/start.sh
EOF
}

run_as_root() {
  if (( EUID == 0 )); then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    fail "此步骤需要管理员权限，请使用 sudo 运行，或先安装 Go 1.25+"
  fi
}

GO_BIN=""

detect_go() {
  if command -v go >/dev/null 2>&1; then
    GO_BIN="$(command -v go)"
  elif [[ -x /usr/local/go/bin/go ]]; then
    GO_BIN="/usr/local/go/bin/go"
  elif [[ -x /opt/homebrew/bin/go ]]; then
    GO_BIN="/opt/homebrew/bin/go"
  else
    return 1
  fi
}

go_is_supported() {
  detect_go || return 1
  local version major minor
  version="$("$GO_BIN" env GOVERSION 2>/dev/null)" || return 1
  version="${version#go}"
  version="${version%%[^0-9.]*}"
  IFS=. read -r major minor _ <<<"$version"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  (( major > 1 || (major == 1 && minor >= 25) ))
}

install_go() {
  if go_is_supported; then
    log "Go $("$GO_BIN" env GOVERSION) 已就绪：$GO_BIN"
    return
  fi

  log "安装 Go 1.25+"
  case "$(uname -s)" in
    Darwin)
      command -v brew >/dev/null 2>&1 \
        || fail "请先安装 Go 1.25+（https://go.dev/dl/），然后重新运行 install"
      brew install go
      hash -r
      ;;
    Linux)
      command -v curl >/dev/null 2>&1 || { run_as_root apt-get update; run_as_root apt-get install -y curl; }
      local architecture version archive temporary
      case "$(uname -m)" in
        x86_64|amd64) architecture="amd64" ;;
        aarch64|arm64) architecture="arm64" ;;
        *) fail "当前 Linux 架构请先从 https://go.dev/dl/ 安装 Go 1.25+" ;;
      esac
      version="1.25.5"
      archive="go${version}.linux-${architecture}.tar.gz"
      temporary="$(mktemp -d)"
      curl -fsSL "https://go.dev/dl/${archive}" -o "$temporary/$archive"
      run_as_root rm -rf /usr/local/go
      run_as_root tar -C /usr/local -xzf "$temporary/$archive"
      rm -rf "$temporary"
      ;;
    *)
      fail "请先安装 Go 1.25+，然后重新运行 install"
      ;;
  esac

  go_is_supported || fail "Go 安装后仍不可用，请检查安装位置或 PATH"
}

prepare_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$ROOT_DIR/.env.example" "$ENV_FILE"
    log "已创建 .env"
  fi

  command -v openssl >/dev/null 2>&1 || fail "需要 openssl 来生成 JWT_SECRET"
  local secret
  secret="$(openssl rand -hex 48)"
  if ! grep -q '^JWT_SECRET=' "$ENV_FILE"; then
    printf '\nJWT_SECRET=%s\n' "$secret" >>"$ENV_FILE"
  elif grep -q '^JWT_SECRET=$' "$ENV_FILE" \
    || grep -q '^JWT_SECRET=replace-with-at-least-32-random-characters$' "$ENV_FILE"; then
    sed -i.bak "s/^JWT_SECRET=.*/JWT_SECRET=${secret}/" "$ENV_FILE"
    rm -f "$ENV_FILE.bak"
  fi
  chmod 600 "$ENV_FILE"
}

require_installation() {
  go_is_supported || fail "需要 Go 1.25+，请先运行 ./apps/server/start.sh install"
  [[ -f "$ENV_FILE" ]] || fail "缺少 .env，请先运行 ./apps/server/start.sh install"
}

env_value() {
  local key="$1" value
  value="$(sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n 1)"
  value="${value%$'\r'}"
  if [[ "$value" == \"*\" && "$value" == *\" ]] || [[ "$value" == \'*\' && "$value" == *\' ]]; then
    value="${value:1:${#value}-2}"
  fi
  printf '%s' "$value"
}

validate_env() {
  local database_url jwt_secret
  database_url="$(env_value DATABASE_URL)"
  jwt_secret="$(env_value JWT_SECRET)"
  [[ -n "$database_url" ]] || fail ".env 缺少 DATABASE_URL"
  [[ "$database_url" == mysql://* ]] || fail "DATABASE_URL 必须是 mysql:// 连接地址"
  [[ "$database_url" != mysql://shadowedge:change-me@* ]] \
    || fail "请先编辑 .env，把 DATABASE_URL 改为真实 MySQL 连接地址"
  (( ${#jwt_secret} >= 32 )) || fail "JWT_SECRET 至少需要 32 位，请运行 ./apps/server/start.sh install"
}

build_server() {
  go_is_supported || fail "需要 Go 1.25+"
  log "构建 Go 服务器"
  mkdir -p "$ROOT_DIR/apps/server/dist"
  (cd "$ROOT_DIR/apps/server" && "$GO_BIN" build -trimpath -o dist/shadowedge-server ./cmd/shadowedge-server)
}

read_pid() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  pid="$(cat "$PID_FILE")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$pid"
}

server_is_running() {
  local pid="${1:-}"
  [[ -n "$pid" ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ps -p "$pid" -o command= 2>/dev/null | grep -F "$SERVER_ENTRY" >/dev/null
}

server_port() {
  local port
  port="$(env_value PORT)"
  printf '%s' "${port:-8787}"
}

health_check() {
  local port="$1"
  curl --fail --silent --show-error --max-time 2 "http://127.0.0.1:${port}/healthz" >/dev/null 2>&1
}

launchd_pid() {
  launchctl list | awk -v label="$LAUNCHD_LABEL" \
    '$3 == label && $1 ~ /^[0-9]+$/ { print $1; exit }'
}

refresh_launchd_pid() {
  [[ "$(uname -s)" == "Darwin" && -f "$LAUNCHD_PLIST" ]] || return 0
  local pid
  pid="$(launchd_pid 2>/dev/null || true)"
  if [[ "$pid" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$pid" >"$PID_FILE"
  fi
}

write_launchd_service() {
  mkdir -p "$(dirname "$LAUNCHD_PLIST")"
  cat >"$LAUNCHD_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${SERVER_ENTRY}</string></array>
  <key>WorkingDirectory</key><string>${ROOT_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${PATH}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${LOG_FILE}</string>
  <key>StandardErrorPath</key><string>${LOG_FILE}</string>
</dict>
</plist>
EOF
  plutil -lint "$LAUNCHD_PLIST" >/dev/null
}

stop_server() {
  local launchd_was_loaded=0
  if [[ "$(uname -s)" == "Darwin" && -f "$LAUNCHD_PLIST" ]]; then
    if launchctl list | grep -F "$LAUNCHD_LABEL" >/dev/null; then
      launchctl unload "$LAUNCHD_PLIST"
      launchd_was_loaded=1
    fi
  fi

  local pid
  pid="$(read_pid 2>/dev/null || true)"
  if ! server_is_running "$pid"; then
    rm -f "$PID_FILE"
    if (( launchd_was_loaded )); then
      log "服务器已停止"
    else
      log "服务器当前未运行"
    fi
    return
  fi

  log "停止服务器（PID ${pid}）"
  kill "$pid"
  local attempt
  for attempt in {1..20}; do
    if ! server_is_running "$pid"; then
      rm -f "$PID_FILE"
      log "服务器已停止"
      return
    fi
    sleep 0.5
  done

  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  log "服务器已强制停止"
}

start_server() {
  mkdir -p "$RUNTIME_DIR"
  chmod 700 "$RUNTIME_DIR"
  touch "$LOG_FILE"
  chmod 600 "$LOG_FILE"

  validate_env

  local pid
  pid="$(read_pid 2>/dev/null || true)"
  if [[ "$(uname -s)" == "Darwin" && -f "$LAUNCHD_PLIST" ]] || server_is_running "$pid"; then
    stop_server
  else
    rm -f "$PID_FILE"
  fi

  local port
  port="$(server_port)"
  log "启动 Go 服务器，端口：$port"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    write_launchd_service
    launchctl load -w "$LAUNCHD_PLIST"
    pid="$(launchd_pid 2>/dev/null || true)"
  else
    nohup "$SERVER_ENTRY" >>"$LOG_FILE" 2>&1 </dev/null &
    pid=$!
  fi
  [[ -n "$pid" ]] && printf '%s\n' "$pid" >"$PID_FILE"

  local attempt
  for attempt in {1..30}; do
    if [[ "$(uname -s)" == "Darwin" ]]; then
      refresh_launchd_pid
      pid="$(read_pid 2>/dev/null || true)"
    fi
    if health_check "$port"; then
      log "部署完成：http://127.0.0.1:${port}"
      log "PID：${pid}；日志：$LOG_FILE"
      log "其他电脑请在客户端填写 http://<本机IP>:${port}；公网使用 HTTPS 反向代理"
      return
    fi
    if [[ -n "$pid" ]] && ! server_is_running "$pid"; then
      stop_server
      tail -n 40 "$LOG_FILE" >&2 || true
      fail "服务器启动失败，请检查上方日志和 .env"
    fi
    sleep 1
  done

  stop_server
  tail -n 40 "$LOG_FILE" >&2 || true
  fail "健康检查超时，服务器已停止"
}

show_status() {
  refresh_launchd_pid
  local pid
  pid="$(read_pid 2>/dev/null || true)"
  if ! server_is_running "$pid"; then
    rm -f "$PID_FILE"
    log "服务器未运行"
    return 1
  fi

  local port
  port="$(server_port)"
  if health_check "$port"; then
    log "服务器运行正常：http://127.0.0.1:${port}（PID ${pid}）"
  else
    log "进程仍在运行，但健康检查失败（PID ${pid}）"
    return 1
  fi
}

install() {
  install_go
  prepare_env
  build_server
  cat <<EOF

[ShadowEdge] 安装完成。
[ShadowEdge] 下一步：编辑 ${ENV_FILE}，填写真实的 DATABASE_URL。
[ShadowEdge] 如需邮箱验证或找回密码，同时填写 SMTP_URL 和 MAIL_FROM。
[ShadowEdge] 然后运行 ./apps/server/start.sh 部署并启动。
EOF
}

deploy() {
  require_installation
  build_server
  start_server
}

case "${1:-deploy}" in
  install) install ;;
  deploy|start|restart) deploy ;;
  stop) stop_server ;;
  status) show_status ;;
  logs)
    [[ -f "$LOG_FILE" ]] || fail "暂无日志，请先运行 ./apps/server/start.sh"
    tail -n 80 -f "$LOG_FILE"
    ;;
  help|-h|--help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
