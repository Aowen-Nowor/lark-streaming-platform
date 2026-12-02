# 贡献指南

欢迎为 lark-streaming-platform 做贡献！报 bug、提功能、补文档、交代码都欢迎。

## 提 Issue

- 先搜已有 Issue，避免重复。
- Bug 用「Bug 报告」模板：复现步骤、期望、实际、环境（Node 版本、哪个 agent、
  是长连接还是卡片回调出的问题）。
- 安全问题不要公开提：涉及凭证、验签绕过、密钥泄漏的问题请私下联系维护者，
  不要把真实凭证贴进 Issue。

## 提 PR

1. Fork，基于 `main` 新建分支（`fix/xxx`、`feat/xxx`）。
2. 一个 PR 只做一件事。
3. 提交前本地跑通 `npm run typecheck && npm test`。
4. 大的架构或协议改动先提 Issue：先改 `docs/design/` 对应文档，再动代码。
5. 协议改动必须同时更新 `src/protocol/types.ts`、`docs/design/01-protocol.md`
   与 `test/protocol.test.ts`——三者不一致视为未完成。

## 本地开发

```bash
git clone https://github.com/Aowen-Nowor/lark-streaming-platform.git
cd lark-streaming-platform
npm ci --no-audit --no-fund  # 单独联网预备 npm 缓存（已有缓存可省略）
npm run verify        # node>=22 → 离线锁文件安装 → tsc --noEmit → 全量 vitest run
```

测试不需要真实飞书凭证：`FakeTransport` 只实现引擎消费面，不发网络请求。
真实端点另有一条入口（会往真实群发卡片，需显式确认）：

```bash
FEISHU_E2E_REAL=1 FEISHU_APP_ID=cli_xxx FEISHU_APP_SECRET=xxx \
FEISHU_CHAT_ID=oc_xxx npm run smoke
```

Hermes 薄壳（需要 Hermes 本机安装）：

```bash
cp -r python/hermes-plugin ~/.hermes/plugins/lsp-feishu
hermes plugins doctor ~/.hermes/plugins/lsp-feishu --ci
```

旧的 Python 实现冻结在 `legacy/python/`：不接受新功能，只用作行为对照。发现
缺陷请修 TypeScript 侧。

## 代码规范

- 分层单向：`render` / `transport` 不 import 上层；`engine` 不出现任何 agent 名字；
  `render` 是纯函数（无 IO、无时钟、无随机）。
- 新增飞书错误码：先进 `src/transport/errors.ts` 的码表，再补 `test/transport.test.ts`
  与本文件同级的 `docs/design/06-knowledge-freeze.md`。
- 日志只记 id、错误码与长度，不记消息内容与密钥（用 `sanitizeMessage`）。
- 不提交真实凭证：`app_id` / `app_secret` / token 只经环境变量注入。
- 不改版本号：`package.json` 的 `0.0.1` 由维护者明示变更（ADR D10）。
