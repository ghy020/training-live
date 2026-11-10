#!/usr/bin/env bash
# ============================================================================
# deploy-generic.sh —— 从本机把源码推到任意 Linux 服务器并拉起服务
#
# 与 install-local.sh 的区别：本脚本在「有源码和 SSH 密钥的开发机」上跑，
# 负责打包上传 + 远程调用安装逻辑；install-local.sh 在服务器上直接跑。
#
# 用法（TL_HOST 必填，不内置任何默认 IP）：
#   TL_HOST=192.0.2.10 bash deploy-generic.sh
#   TL_HOST=example.com TL_PORT=8080 TL_CODE=2468 TL_DIR=/srv/tl bash deploy-generic.sh
# ============================================================================
set -euo pipefail

HOST="${TL_HOST:-}"
[ -n "$HOST" ] || { echo "必须指定 TL_HOST，例如：TL_HOST=198.51.100.4 bash deploy-generic.sh"; exit 2; }
SSH_USER="${TL_USER:-root}"
APP="${TL_DIR:-/opt/training-live}"
PORT="${TL_PORT:-80}"
CODE="${TL_CODE:-}"
TITLE="${TL_TITLE:-}"
SUF=$([ "$PORT" = "80" ] && echo "" || echo ":$PORT")
SSH="ssh -o ConnectTimeout=12 -o StrictHostKeyChecking=accept-new ${SSH_USER}@${HOST}"

# 源码目录探测：兼容「部署/ 与源码同级」的扁平交付结构，也兼容旧的 源码/training-live 嵌套结构
HERE="$(cd "$(dirname "$0")" && pwd)"
for cand in "$HERE/.." "$HERE/../源码/training-live" "$HERE/../training-live" "$HERE"; do
  if [ -f "$cand/server.js" ]; then SRC="$(cd "$cand" && pwd)"; break; fi
done
[ -n "${SRC:-}" ] || { echo "找不到源码（server.js）。请确认本脚本位于源码根目录的 部署/ 子目录内"; exit 1; }

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; }

say "1/5 SSH 连通性"
${SSH} 'echo "  目标 $(hostname) / $(uname -m) / 可用内存 $(free -m|awk "/Mem/{print \$7}")MB"' || {
  bad "连不上 ${SSH_USER}@${HOST}。请确认密钥已授权、22 端口可达。"; exit 1; }

say "2/5 上传源码（排除 data/，服务器上的成绩不会被覆盖）"
cd "$SRC"
${SSH} "mkdir -p ${APP}/.backup ${APP}/data/projects"
# 备份判断必须在「服务器上」做：在本地判断 /opt/... 永远不存在，会误报首次部署
if ${SSH} "test -f ${APP}/server.js"; then
  ${SSH} "cd ${APP} && tar -czf .backup/code-\$(date +%Y%m%d-%H%M%S).tgz server.js lib web scripts 部署 2>/dev/null; ls -1t .backup | head -3"
  echo "  旧代码已备份（只新增，不删除）"
else
  echo "  服务器上还没有代码，首次部署无需备份"
fi
COPYFILE_DISABLE=1 tar --no-xattrs -czf - \
  --exclude './data' --exclude './.git' --exclude '*.log' --exclude './node_modules' --exclude './.DS_Store' \
  server.js lib web scripts 部署 2>/dev/null \
  | ${SSH} "cat > /tmp/tl-code.tgz && tar -xzf /tmp/tl-code.tgz -C ${APP} && echo '  已解压：' && ls -1 ${APP}"
ok "源码已更新到 ${APP}"

say "3/5 远程执行安装（装 Node、写 systemd、启动）"
ARGS="--src ${APP} --port ${PORT}"
[ -n "$CODE" ] && ARGS="$ARGS --code ${CODE}"
[ -n "$TITLE" ] && ARGS="$ARGS --title '${TITLE}'"
# 必须用 `--` 结束 bash 自身的选项解析，否则 --src/--port 会被 bash 当成自己的参数而报 "invalid option"
${SSH} "bash -s -- ${ARGS}" < "${SRC}/部署/install-local.sh"

say "4/5 公网/外网探活"
PROBE="/api/state"; [ -n "$CODE" ] && PROBE="/api/state?code=${CODE}"
PUB="$(curl -s -m 12 -o /dev/null -w '%{http_code}' "http://${HOST}${SUF}${PROBE}" || echo 000)"
case "$PUB" in
  200) ok "外部访问正常（HTTP 200）";;
  401) ok "外部可达（HTTP 401 = 服务正常且入场码已生效，属预期）";;
  000) bad "外部探测超时/连不上。请检查防火墙或云安全组是否放行 ${PORT}，以及 ${HOST} 是否为公网可达地址。";;
  *)   bad "外部探测返回 HTTP ${PUB}，请查服务器日志 /var/log/training-live.log";;
esac

say "5/5 验收建议"
echo "  在开发机跑公网体检（会注册自检学员、跑完自动清场）："
echo "    TL_URL=http://${HOST}${SUF} TL_COACH_PASS=<deploy.env 里的口令> node --no-warnings scripts/online-check.js"
echo ""
echo "============================================================"
echo "  学员端   http://${HOST}${SUF}/student$([ -n "$CODE" ] && echo "?code=${CODE}")"
echo "  导师后台 http://${HOST}${SUF}/coach"
echo "  数据大屏 http://${HOST}${SUF}/board$([ -n "$CODE" ] && echo "?code=${CODE}")"
echo "  遥控器   http://${HOST}${SUF}/remote"
echo "  口令：ssh ${SSH_USER}@${HOST} \"grep COACH_PASS ${APP}/deploy.env\""
echo "  日志：ssh ${SSH_USER}@${HOST} \"tail -100 /var/log/training-live.log\""
echo "============================================================"
