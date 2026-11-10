# 培训现场互动系统 · 容器镜像
# 构建：docker build -f 部署/Dockerfile -t training-live .
# 运行：见 docker-compose.example.yml，或
#   docker run -d --name tl -p 80:80 -v tl-data:/app/data --restart unless-stopped training-live

FROM node:22-bookworm-slim

WORKDIR /app

# 只要这几样，零 npm 依赖，不需要 npm install
COPY server.js ./
COPY lib/ ./lib/
COPY web/ ./web/
COPY scripts/ ./scripts/

# 数据落卷，不放镜像层
RUN mkdir -p /app/data/projects

ENV NODE_ENV=production \
    PORT=80 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    MAX_UPLOAD_MB=30
# 首次启动固化用（之后在后台改不会被顶回去）：
#   -e ACCESS_CODE=2468 -e COACH_PASS=你的口令 -e SESSION_TITLE=场次标题

EXPOSE 80
VOLUME ["/app/data"]

# --no-warnings 屏蔽 node:sqlite 的实验特性提示
CMD ["node", "--no-warnings", "server.js"]
