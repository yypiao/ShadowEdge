#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

ENV_FILE="$ROOT_DIR/.env"
RUNTIME_DIR="$ROOT_DIR/data/server"
PID_FILE="$RUNTIME_DIR/server.pid"
LOG_FILE="$RUNTIME_DIR/server.log"
SERVER_ENTRY="$ROOT_DIR/apps/server/dist/index.js"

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
  ./.start.sh install   安装 Node.js、pnpm 和项目依赖，并生成 .env
  ./.start.sh           构建、部署并启动服务器
  ./.start.sh stop      停止服务器
  ./.start.sh status    查看服务器状态
  ./.start.sh logs      持续查看服务器日志

首次使用：
  1. ./.start.sh install
  2. 编辑 .env，填写 DATABASE_URL；需要邮件功能时填写 SMTP_URL
  3. ./.start.sh
EOF
}

run_as_root() {
  if (( EUID == 0 )); then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    fail "此步骤需要管理员权限，请使用 sudo 运行，或先安装 Node.js 22+"
  fi
}

node_is_supported() {
  command -v node >/dev/null 2>&1 \
    && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'
}

install_node() {
  if node_is_supported; then
    log "Node.js $(node --version) 已就绪"
    return
  fi

  log "安装 Node.js 22+"
  case "$(uname -s)" in
    Linux)
      command -v apt-get >/dev/null 2>&1 \
        || fail "自动安装目前支持 Ubuntu/Debian；其他 Linux 发行版请先安装 Node.js 22+"
      run_as_root apt-get update
      run_as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg
      curl -fsSL https://deb.nodesource.com/setup_22.x | run_as_root bash -
      run_as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
      ;;
    Darwin)
      command -v brew >/dev/null 2>&1 \
        || fail "请先安装 Homebrew 和 Node.js 22+，然后重新运行 install"
      brew install node
      brew link --overwrite node
      ;;
    *)
      fail "请先安装 Node.js 22+，然后重新运行 install"
      ;;
  esac

  hash -r
  node_is_supported || fail "Node.js 安装后仍不可用，请检查 PATH"
}

install_pnpm() {
  local package_manager pnpm_version
  package_manager="$(node -p "require('./package.json').packageManager")"
  pnpm_version="${package_manager#*@}"

  if command -v corepack >/dev/null 2>&1; then
    corepack enable 2>/dev/null || run_as_root corepack enable
    corepack prepare "pnpm@${pnpm_version}" --activate
  elif ! command -v pnpm >/dev/null 2>&1; then
    npm install --global "pnpm@${pnpm_version}" 2>/dev/null \
      || run_as_root npm install --global "pnpm@${pnpm_version}"
  fi

  hash -r
  command -v pnpm >/dev/null 2>&1 || fail "pnpm 安装失败"
  log "pnpm $(pnpm --version) 已就绪"
}

prepare_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$ROOT_DIR/.env.example" "$ENV_FILE"
    log "已创建 .env"
  fi

  local secret
  secret="$(node -e "process.stdout.write(require('node:crypto').randomBytes(48).toString('base64url'))")"
  if ! grep -q '^JWT_SECRET=' "$ENV_FILE"; then
    printf '\nJWT_SECRET=%s\n' "$secret" >>"$ENV_FILE"
  elif grep -qE '^JWT_SECRET=(|replace-with-at-least-32-random-characters)$' "$ENV_FILE"; then
    sed -i.bak "s/^JWT_SECRET=.*/JWT_SECRET=${secret}/" "$ENV_FILE"
    rm -f "$ENV_FILE.bak"
  fi
  chmod 600 "$ENV_FILE"
}

require_installation() {
  node_is_supported || fail "需要 Node.js 22+，请先运行 ./.start.sh install"
  command -v pnpm >/dev/null 2>&1 || fail "需要 pnpm，请先运行 ./.start.sh install"
  [[ -f "$ENV_FILE" ]] || fail "缺少 .env，请先运行 ./.start.sh install"
}

validate_env() {
  grep -q '^DATABASE_URL=' "$ENV_FILE" || fail ".env 缺少 DATABASE_URL"
  if grep -q '^DATABASE_URL=mysql://shadowedge:change-me@' "$ENV_FILE"; then
    fail "请先编辑 .env，把 DATABASE_URL 改为真实 MySQL 连接地址"
  fi
  if grep -q '^JWT_SECRET=replace-with-at-least-32-random-characters$' "$ENV_FILE"; then
    fail "请先运行 ./.start.sh install 生成安全密钥"
  fi

  node --input-type=module -e \
    "const { validateProductionConfig } = await import('./apps/server/dist/config.js'); validateProductionConfig();"
}

build_server() {
  log "安装服务端及共享模块依赖"
  pnpm --filter '@shadowedge/server...' install --frozen-lockfile
  log "构建服务器及共享模块"
  pnpm --filter '@shadowedge/server...' build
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
  node --input-type=module -e \
    "const { config } = await import('./apps/server/dist/config.js'); process.stdout.write(String(config.port));"
}

health_check() {
  local port="$1"
  node -e \
    "fetch('http://127.0.0.1:${port}/healthz', { signal: AbortSignal.timeout(2000) }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"
}

stop_server() {
  local pid
  pid="$(read_pid 2>/dev/null || true)"
  if ! server_is_running "$pid"; then
    rm -f "$PID_FILE"
    log "服务器当前未运行"
    return
  fi

  log "停止服务器（PID $pid）"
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
  if server_is_running "$pid"; then
    stop_server
  else
    rm -f "$PID_FILE"
  fi

  local port
  port="$(server_port)"
  log "启动服务器，端口：$port"
  nohup node "$SERVER_ENTRY" >>"$LOG_FILE" 2>&1 </dev/null &
  pid=$!
  printf '%s\n' "$pid" >"$PID_FILE"

  local attempt
  for attempt in {1..30}; do
    if health_check "$port"; then
      log "部署完成：http://127.0.0.1:${port}"
      log "PID：$pid；日志：$LOG_FILE"
      log "其他电脑请在客户端填写 http://<本机IP>:${port}；公网使用 HTTPS 反向代理"
      return
    fi
    if ! server_is_running "$pid"; then
      rm -f "$PID_FILE"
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
    log "服务器运行正常：http://127.0.0.1:${port}（PID $pid）"
  else
    log "进程仍在运行，但健康检查失败（PID $pid）"
    return 1
  fi
}

install() {
  install_node
  install_pnpm
  prepare_env
  build_server
  cat <<EOF

[ShadowEdge] 安装完成。
[ShadowEdge] 下一步：编辑 $ENV_FILE，填写真实的 DATABASE_URL。
[ShadowEdge] 如需邮箱验证或找回密码，同时填写 SMTP_URL 和 MAIL_FROM。
[ShadowEdge] 然后运行 ./.start.sh 部署并启动。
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
    [[ -f "$LOG_FILE" ]] || fail "暂无日志，请先运行 ./.start.sh"
    tail -n 80 -f "$LOG_FILE"
    ;;
  help|-h|--help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
