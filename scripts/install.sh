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
      echo "用法：bash scripts/install.sh [--target <app目录>]"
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
  echo "需要管理员权限向 $TARGET_DIR 写入补丁文件并备份原始 dy.js / dy-tray.js，即将弹出系统认证框…"
  if command -v pkexec >/dev/null 2>&1; then
    exec pkexec /usr/bin/bash "$SCRIPT_PATH" "${ORIG_ARGS[@]}"
  else
    echo "✖ 未找到 pkexec，请在终端手动运行：sudo bash \"$SCRIPT_PATH\" ${ORIG_ARGS[*]}" >&2
    exit 1
  fi
fi

if pgrep -f '^/opt/apps/com\.douyin\.otohime/files/douyin' >/dev/null 2>&1; then
  echo "⚠ 检测到抖音客户端正在运行，安装完成后请完全退出并重新启动抖音以使补丁生效。"
fi

NODE_BIN="$(command -v node || echo /usr/bin/node)"
"$NODE_BIN" "$PROJECT_DIR/scripts/patch-lib.js" install "$TARGET_DIR"
echo "✔ 完成！重启抖音后在分享浮窗「复制」旁点击「解析」即可一键无水印下载（也可用托盘菜单或 Ctrl+Shift+D）。"
