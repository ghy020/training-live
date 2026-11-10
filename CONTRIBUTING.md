# 贡献指南

感谢你愿意改进 training-live。

## 开发环境

需要 **Node.js 22.5 以上**（使用内置 `node:sqlite`）。本项目**零第三方依赖、无 npm install、无 CDN、无构建步骤**——这是为了培训现场断网也能跑，请勿引入 npm 包或打包工具。

```bash
git clone https://github.com/yongsjp41-crypto/training-live.git
cd training-live
node -e "require('node:sqlite')"            # 不报错即满足运行环境
DATA_DIR=$PWD/data PORT=8080 node --no-warnings server.js
# 打开 http://localhost:8080/coach（导师）、/student?code=8888（学员）、/board?code=8888（大屏）
```

macOS 也可直接双击 `启动-Mac.command`。改任何代码前请先读 `AGENTS.md` 第 3、4 节（强制工作流与六条红线）以及 `交接/03-设计约束与不变量.md`。

## 自测

提交 PR 前必须通过，**254 项一项都不许跳过**：

```bash
node --no-warnings scripts/selftest.js        # 本地端到端自检，必须全绿
for f in server.js lib/*.js scripts/*.js web/assets/*.js; do node --check "$f"; done
bash -n 部署/*.sh 启动-Mac.command           # shell 脚本语法
```

`.github/workflows/ci.yml` 在 Node 22 上跑同样的检查。公网体检 `scripts/online-check.js` 会重置场次，只在你自己的测试实例上跑。

## 提交规范

- 一个 PR 聚焦一件事，描述里写清「改了什么、为什么」。
- 先写一条会失败的断言，再改代码，最后让 `selftest.js` 全绿。
- 不提交 `data/`、`deploy.env`、`.env`、密钥、真实业务数据、构建产物或截图二进制。
- 不引入第三方依赖；修改 `web/assets/qr-vendor.js` 时保留原始版权头，并在 README 致谢里注明。
- 新增设置项要确认 `lib/db.js` 的项目继承逻辑覆盖到它，否则每开新项目会退回默认弱口令。

## 行为准则

参与本项目即表示同意 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
