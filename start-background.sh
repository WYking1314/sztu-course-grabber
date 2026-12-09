#!/usr/bin/env sh
# 后台启动网页控制台（关掉终端也不会停）
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js 18+：https://nodejs.org/"
  exit 1
fi
nohup node src/cli.mjs ui >/dev/null 2>&1 &
sleep 1
echo "已在后台启动，控制台: http://127.0.0.1:8787/"
echo "停止请执行: ./stop.sh"
