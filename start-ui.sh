#!/usr/bin/env sh
# 启动网页控制台（前台运行，Ctrl+C 退出）
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js 18+：https://nodejs.org/"
  exit 1
fi
exec node src/cli.mjs ui
