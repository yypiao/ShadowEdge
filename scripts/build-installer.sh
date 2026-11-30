#!/usr/bin/env bash

set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

trap 'printf "\n❌ 打包失败：脚本第 %s 行。\n" "$LINENO" >&2' ERR

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '❌ 当前脚本只支持 macOS。\n' >&2
  exit 1
fi

if [[ "$(uname -m)" != "arm64" ]]; then
  printf '❌ 当前安装包仅支持 Apple Silicon（arm64）Mac。\n' >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  printf '❌ 未找到 pnpm，请先安装 Node.js 22+ 和 pnpm。\n' >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  printf '❌ 未找到 Node.js，请先安装 Node.js 22+。\n' >&2
  exit 1
fi

VERSION="$(node -p "require('./apps/desktop/package.json').version")"
DMG_PATH="$ROOT_DIR/apps/desktop/release/JUNJIE-$VERSION-macOS-arm64.dmg"

printf '\n========================================\n'
printf ' 钧界 JUNJIE macOS 安装包构建\n'
printf ' 版本：%s\n' "$VERSION"
printf ' 架构：arm64\n'
printf '========================================\n\n'

if [[ -n "${SHADOWEDGE_KERNEL_EXECUTABLE:-}" ]]; then
  printf '使用指定内核：%s\n' "$SHADOWEDGE_KERNEL_EXECUTABLE"
else
  printf '使用默认正式内核（将自动校验版本）\n'
fi

printf '\n[1/4] 检查类型并运行测试…\n'
pnpm typecheck
pnpm test

printf '\n[2/4] 构建应用及 DMG 安装包…\n'
pnpm --filter @shadowedge/desktop dist

if [[ ! -f "$DMG_PATH" ]]; then
  printf '❌ 未找到预期安装包：%s\n' "$DMG_PATH" >&2
  exit 1
fi

printf '\n[3/4] 校验 DMG 完整性…\n'
hdiutil verify "$DMG_PATH"

printf '\n[4/4] 计算 SHA-256…\n'
SHA256="$(shasum -a 256 "$DMG_PATH" | awk '{print $1}')"
printf '%s  %s\n' "$SHA256" "$DMG_PATH" > "$DMG_PATH.sha256"

printf '\n========================================\n'
printf '✅ 安装包构建完成\n'
printf '文件：%s\n' "$DMG_PATH"
printf '大小：%s\n' "$(du -h "$DMG_PATH" | awk '{print $1}')"
printf 'SHA-256：%s\n' "$SHA256"
printf '========================================\n\n'

if [[ "${SHADOWEDGE_NO_OPEN:-0}" != "1" ]]; then
  open -R "$DMG_PATH"
fi
