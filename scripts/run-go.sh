#!/usr/bin/env bash
set -euo pipefail

if command -v go >/dev/null 2>&1; then
  GO_BIN="$(command -v go)"
elif [[ -x /usr/local/go/bin/go ]]; then
  GO_BIN="/usr/local/go/bin/go"
elif [[ -x /opt/homebrew/bin/go ]]; then
  GO_BIN="/opt/homebrew/bin/go"
else
  printf '[ShadowEdge] 错误：需要 Go 1.25+，请先运行 ./apps/server/start.sh install\n' >&2
  exit 1
fi

cd "$(dirname "$0")/../apps/server"
exec "$GO_BIN" "$@"
