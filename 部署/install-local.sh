#!/usr/bin/env bash
# ============================================================================
# install-local.sh —— 在服务器本机一键安装/更新「培训现场互动系统」
#
# 适用：已经把源码放到服务器上的场景（scp / git / 解压交付包均可）。
# 做的事：装 Node 22（已有则跳过）→ 建数据目录 → 写 systemd 单元 → 启动 → 探活。
# 全程不删除任何已有数据；重复执行是安全的（幂等）。
#
# 用法（root 或可 sudo）：
#   bash install-local.sh --src /opt/training-live --port 80 --code 2468
# ============================================================================
set -euo pipefail

SRC="/opt/training-live"
PORT="80"
HOST_BIND="0.0.0.0"
CODE=""
PASS=""
TITLE=""
NODE_DIR="/usr/local/node22"
NODE_VER="v22.20.0"

while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC="$2"; shift 2;;
    --port) PORT="$2"; shift 2;;
    --host) HOST_BIND="$2"; shift 2;;
    --code) CODE="$2"; shift 2;;
    --pass) PASS="$2"; shift 2;;
    --title) TITLE="$2"; shift 2;;
    *) echo "未知参数：$1"; exit 2;;
  esac
done

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }

[ "$(id -u)" = "0" ] || { echo "需要 root 权限（装 Node 与写 systemd 单元）"; exit 1; }
[ -f "$SRC/server.js" ] || { echo "找不到 $SRC/server.js，请用 --src 指定源码目录"; exit 1; }

say "1/5 检查 Node 22（需要内置 node:sqlite）"
NODE=""
for c in "$NODE_DIR/bin/node" "$(command -v node || true)"; do
  if [ -n "$c" ] && [ -x "$c" ] && "$c" -e 'require("node:sqlite")' >/dev/null 2>&1; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  echo "  正在安装 Node $NODE_VER（约 30MB）…"
  ARCH=$(uname -m); case "$ARCH" in
    x86_64) A="linux-x64";; aarch64|arm64) A="linux-arm64";;
    *) echo "  不支持的架构 $ARCH，请手动安装 Node 22"; exit 1;;
  esac
  mkdir -p /usr/local/src && cd /usr/local/src
  OK=0
  for U in "https://npmmirror.com/mirrors/node/$NODE_VER/node-$NODE_VER-$A.tar.xz" \
           "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-$A.tar.xz"; do
    if curl -fsSL --retry 3 -o n.tar.xz "$U" && tar -xJf n.tar.xz; then OK=1; break; fi
  done
  [ "$OK" = 1 ] || { echo "  Node 下载失败：请确认服务器能访问外网，或手动安装 Node 22"; exit 1; }
  [ -d "$NODE_DIR" ] || mv "node-$NODE_VER-$A" "$NODE_DIR"
  NODE="$NODE_DIR/bin/node"
  "$NODE" -e 'require("node:sqlite")' >/dev/null 2>&1 || { echo "  这个 Node 没有 node:sqlite，请升级到 22.5+"; exit 1; }
fi
echo "  使用 $("$NODE" -v) @ $NODE"

say "2/5 数据目录（已存在则原样保留）"
mkdir -p "$SRC/data/projects"
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
ok "$SRC/data 就绪"

say "3/5 配置 deploy.env（已存在则不覆盖口令）"
if [ ! -f "$SRC/deploy.env" ]; then
  GEN_PASS="${PASS:-$(head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-8)}"
  {
    echo "PORT=$PORT"
    echo "HOST=$HOST_BIND"
    echo "DATA_DIR=$SRC/data"
    [ -n "$CODE" ] && echo "ACCESS_CODE=$CODE"
    echo "COACH_PASS=$GEN_PASS"
    [ -n "$TITLE" ] && echo "SESSION_TITLE=$TITLE"
  } > "$SRC/deploy.env"
  chmod 600 "$SRC/deploy.env"
  echo "  已生成 $SRC/deploy.env"
  echo "  初始导师口令：$GEN_PASS   （登录后请在「设置 → 导师口令」改掉）"
else
  echo "  deploy.env 已存在，保持不变（你改过的口令不会被顶回去）"
fi

say "4/5 写 systemd 单元并启动"
cat > /etc/systemd/system/training-live.service <<UNIT
[Unit]
Description=培训现场互动系统（学员端/导师端/数据大屏/遥控器）
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$SRC
EnvironmentFile=-$SRC/deploy.env
ExecStart=$NODE --no-warnings $SRC/server.js
Restart=always
RestartSec=3
StandardOutput=append:/var/log/training-live.log
StandardError=append:/var/log/training-live.log
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable training-live >/dev/null 2>&1 || true
systemctl restart training-live
sleep 2
systemctl is-active training-live

say "5/5 探活"
# 探活要带入场码；没带时 401 也是健康的（说明门槛生效），只有连不上/5xx 才是故障
PROBE="/api/state"; [ -n "$CODE" ] && PROBE="/api/state?code=${CODE}"
ST=$(curl -s -m 6 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}${PROBE}" || echo 000)
case "$ST" in
  200) echo "  本机探活 HTTP 200 ✓" ;;
  401) echo "  本机探活 HTTP 401 ✓（服务正常，入场码已生效）" ;;
  000) echo "  本机探活失败：服务可能没起来，看 journalctl -u training-live -n 30" ;;
  *)   echo "  本机探活 HTTP $ST（异常，请查日志）" ;;
esac
# 云服务器上 hostname -I 只有内网地址；依次尝试公网出口地址与云厂商元数据
PUB=$(curl -4 -s --max-time 3 https://ifconfig.me 2>/dev/null || curl -4 -s --max-time 3 https://api.ipify.org 2>/dev/null || true)
[ -z "$PUB" ] && PUB=$(curl -s --max-time 2 http://100.100.100.100/latest/meta-data/eipv4 2>/dev/null || true)
PRIV=$(hostname -I 2>/dev/null | awk '{print $1}')
SUF=$([ "$PORT" = "80" ] && echo "" || echo ":$PORT")
echo ""
echo "============================================================"
if [ -n "$PUB" ]; then
  echo "  学员端   http://${PUB}${SUF}/student$([ -n "$CODE" ] && echo "?code=${CODE}")"
  echo "  导师后台 http://${PUB}${SUF}/coach"
  echo "  数据大屏 http://${PUB}${SUF}/board$([ -n "$CODE" ] && echo "?code=${CODE}")"
  echo "  遥控器   http://${PUB}${SUF}/remote"
else
  echo "  服务已启动，但这台机器取不到公网地址（可能没外网出口或没绑 EIP）。"
  echo "  请用你申请时拿到的公网 IP 或域名访问，形如："
  echo "    http://你的公网IP${SUF}/coach"
  [ -n "$PRIV" ] && echo "  同网段内网地址：http://${PRIV}${SUF}/coach"
fi
echo ""
echo "  日志     tail -100 /var/log/training-live.log"
echo "  口令     grep COACH_PASS $SRC/deploy.env   （仅初始值，后台改过就失效）"
echo "============================================================"
