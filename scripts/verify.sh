#!/usr/bin/env bash
# 一处跑完全部离线验证：环境检查 → 依赖 → 类型 → 单测。
# 真飞书冒烟要凭证，单独跑 `npm run smoke`（见 README「真飞书验收」）。
set -euo pipefail

cd "$(dirname "$0")/.."

say() { printf '\n\033[1m== %s ==\033[0m\n' "$1"; }
fail() { printf '\n\033[31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

say "环境"
command -v node >/dev/null || fail "未安装 node（需要 >=22）"
command -v npm  >/dev/null || fail "未安装 npm"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
echo "node $(node -v)  npm $(npm -v)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  fail "node 版本过低：需要 >=22，当前 $(node -v)。可用 nvm install 22 && nvm use 22"
fi

say "依赖"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  echo "（没有 package-lock.json，走 npm install）"
  npm install --no-audit --no-fund
fi

say "类型检查（tsc --noEmit）"
npm run typecheck

say "单元测试（vitest run）"
npm test

say "完成"
cat <<'EOF'
离线验证全部通过。

真飞书冒烟（会往真实群发卡片，需凭证）：
  export FEISHU_E2E_REAL=1
  export FEISHU_APP_ID=cli_xxx FEISHU_APP_SECRET=xxx FEISHU_CHAT_ID=oc_xxx
  npm run smoke

HTTP / 长连接联调：
  export LSP_AGENT=codex        # 或 dsh / hermes
  npm run dev
  后台「事件订阅」与「回调配置」分别选长连接，订阅 im.message.receive_v1 / card.action.trigger。
  新版回调无需公网 IP；HTTP 备用（后台选 webhook）才需公网可达：http://<host>:7810/v1/feishu/callback
EOF
