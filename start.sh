#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# 双击或无参数执行时，默认走完整的构建并重启流程。
exec "$ROOT_DIR/restart.sh" "$@"
