#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_PATH")"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
TARGET_DIR="/opt/apps/com.douyin.otohime/files/resources/app"
ORIG_ARGS=("$@")

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_DIR="$2"
      shift 2
      ;;
    --help|-h)
      echo "用法：bash scripts/uninstall.sh [--target <app目录>]"
      echo "默认目标：$TARGET_DIR"
      exit 0
      ;;
    *)
      echo "未知参数：$1" >&2
      exit 1
      ;;
  esac
done

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "✖ 目标目录不存在：$TARGET_DIR" >&2
  exit 1
fi

if [[ ! -w "$TARGET_DIR" && "$(id -u)" -ne 0 ]]; then
  echo "需要管理员权限从 $TARGET_DIR 还原原始 dy.js / dy-tray.js 并清理补丁文件，即将弹出系统认证框…"
  if command -v pkexec >/dev/null 2>&1; then
    exec pkexec /usr/bin/bash "$SCRIPT_PATH" "${ORIG_ARGS[@]}"
  else
    echo "✖ 未找到 pkexec，请在终端手动运行：sudo bash \"$SCRIPT_PATH\" ${ORIG_ARGS[*]}" >&2
    exit 1
  fi
fi

NODE_BIN="$(command -v node || echo /usr/bin/node)"
"$NODE_BIN" "$PROJECT_DIR/scripts/patch-lib.js" uninstall "$TARGET_DIR"
echo "✔ 卸载完成！如抖音正在运行，请重启客户端。"
