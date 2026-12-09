#!/usr/bin/env sh
# 停止后台运行的网页控制台
cd "$(dirname "$0")" || exit 1
if [ ! -f data/server.pid ]; then
  echo "没有找到 data/server.pid，服务可能没有在运行"
  exit 1
fi
PID=$(cat data/server.pid)
if kill "$PID" 2>/dev/null; then
  echo "已停止进程 $PID"
else
  echo "进程 $PID 不存在或已退出"
fi
rm -f data/server.pid
