#!/bin/bash
# ============================================================================
# 双击我就能跑 —— 培训现场互动系统 · 本机启动
#
# 我会自动：找 Node → 检查版本 → 看端口有没有被占 → 起服务 → 打开浏览器。
# 关掉这个黑色窗口，服务就停了；数据一直在 data/app.db 里，不会丢。
# ============================================================================

DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8080}"
cd "$DIR" || exit 1

echo "================================================"
echo "  培训现场互动系统（学员端 / 导师端 / 数据大屏）"
echo "================================================"

# ---------- 1. 找 Node ----------
NODE=""
for c in "$HOME"/.qwenworkcn/runtime/node-v22*/bin/node "$HOME"/.qwenworkcn/runtime/node/bin/node /usr/local/bin/node /opt/homebrew/bin/node "$(command -v node || true)"; do
  [ -x "$c" ] && NODE="$c" && break
done

if [ -z "$NODE" ]; then
  echo ""
  echo "  ✗ 没有找到 Node.js（需要 v22.5 以上，因为要用它内置的 SQLite）。"
  echo ""
  echo "  两个选择："
  echo "    1) 直接用已部署的公网/内网地址（问部署人员要，形如 http://服务器地址/student）"
  echo "    2) 装一个 Node 22 再双击我：https://nodejs.org/zh-cn 下载 LTS 版安装即可"
  echo ""
  read -n 1 -s -r -p "  按任意键关闭这个窗口…"
  exit 1
fi

VER="$("$NODE" -v | sed 's/v//')"
MAJOR="${VER%%.*}"
if [ "$MAJOR" -lt 22 ]; then
  echo ""
  echo "  ✗ 找到的 Node 是 v$VER，太旧了（低于 22 没有内置 SQLite）。"
  echo "    位置：$NODE"
  echo "    请装 Node 22 LTS 后重试，或直接用已部署的地址（问部署人员要）"
  echo ""
  read -n 1 -s -r -p "  按任意键关闭这个窗口…"
  exit 1
fi
echo "  ✓ Node v$VER（$NODE）"

# ---------- 2. 端口检查 ----------
if curl -s -m 2 "http://127.0.0.1:${PORT}/api/state?code=8888" >/dev/null 2>&1; then
  echo "  ✓ 端口 ${PORT} 上已经有一个本系统在跑了，直接给你打开页面"
  open "http://127.0.0.1:${PORT}/"
  open "http://127.0.0.1:${PORT}/coach"
  open "http://127.0.0.1:${PORT}/board?code=8888"
  exit 0
fi
if lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "  ✗ 端口 ${PORT} 被别的程序占着。换个端口启动即可："
  echo "      PORT=8090 bash \"$0\""
  read -n 1 -s -r -p "  按任意键关闭这个窗口…"
  exit 1
fi

# ---------- 3. 启动 ----------
echo "  ✓ 启动服务（端口 ${PORT}）…"
echo ""
DATA_DIR="$DIR/data" PORT="$PORT" HOST=127.0.0.1 "$NODE" --no-warnings server.js &
SRV=$!
sleep 1.6

if ! kill -0 "$SRV" 2>/dev/null; then
  echo ""
  echo "  ✗ 服务没能起来。常见原因：data/ 目录没写权限，或端口被占。"
  echo "    把上面几行红字截图发给我就行。"
  read -n 1 -s -r -p "  按任意键关闭这个窗口…"
  exit 1
fi

open "http://127.0.0.1:${PORT}/student" 2>/dev/null
open "http://127.0.0.1:${PORT}/coach" 2>/dev/null
open "http://127.0.0.1:${PORT}/board?code=8888" 2>/dev/null

echo ""
echo "  已经帮你在浏览器打开三个页面。同一 WiFi 下的手机可以扫码进场："
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
[ -n "$LAN_IP" ] && echo "    http://${LAN_IP}:${PORT}/student?code=8888"
echo ""
echo "  导师后台初始口令 1234 —— 进「设置」改掉它。"
echo "  想停掉服务：直接关掉这个窗口，或按 Ctrl+C。"
echo ""
wait "$SRV"
