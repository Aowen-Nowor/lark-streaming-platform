<div align="center">

# lark-streaming-platform

**飞书 / Lark 流式卡片平台 — 任何 agent 双向接入**

[![version](https://img.shields.io/badge/version-0.0.1-blue)](CHANGELOG.md)
[![node](https://img.shields.io/badge/node-%E2%89%A522-informational)](#)
[![license](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)
[![status](https://img.shields.io/badge/status-R1%20TypeScript%20%E6%A0%B8%E5%BF%83-green)](docs/design/00-overview.md)

*统一事件协议 · 显式回合状态机 · agent 零感知核心 · 消息永不丢*

</div>

---

## 这是什么

用户在飞书发消息 → 平台把它交给任意 agent（Codex / dsh / Hermes / Claude /
OpenClaw）→ agent 的流式输出实时渲染成飞书卡片：打字机正文、工具与推理面板、
审批与澄清按钮、页脚统计。**agent 只经协议说话，平台不认任何 agent 的名字。**

## 架构

```
飞书（长连接：消息事件 + 新版卡片回调；HTTP 回调备用）
   │
   ▼  src/feishu/      归一化入站、去重、@门控、命令解析
   ▼  src/session/     chat ↔ agent 绑定、/agent /new /stop
   ▼  src/engine/      回合状态机、竞态守卫、降级、GC
   ▼  src/runtime/     codex / dsh / hermes / …
   │
   ├  src/render/      纯函数：RenderState + Theme → CardKit JSON
   └  src/transport/   CardKit/IM REST、seq 自愈、退避、字节预算
```

依赖单向向下：渲染与传输不知道引擎，引擎不知道 agent。

## 快速开始

```bash
npm install
npm run typecheck && npm test

export FEISHU_APP_ID=cli_xxx
export FEISHU_APP_SECRET=xxx
export FEISHU_VERIFICATION_TOKEN=xxx      # HTTP 备用回调验签
export LSP_AGENT=codex                    # codex | dsh | hermes
export LSP_PANEL_DEFAULT_EXPANDED=0       # 默认折叠；设为 1 可默认展开面板
npm run dev
```

企业自建应用在飞书后台分别配置两处：

- 「事件订阅」选择长连接，订阅 `im.message.receive_v1`；
- 「回调配置」也选择长连接，添加新版 `card.action.trigger`。

然后在飞书里 @ 机器人发一条消息即可。长连接无需公网 IP、域名或内网穿透。
HTTP 回调端点 `http://<host>:7810/v1/feishu/callback` 保留为备用，供后台选择
webhook 的应用使用，此时才需要公网可达的地址（本地监听需反代或隧道）。
老版 `card.action.trigger_v1` / message card return 仍只能走 HTTP。
长连接回调须在 3 秒内处理；同一应用为集群模式、不广播，最多 50 条长连接。

## 真飞书验收（L3）

离线全部验证（环境 → npm 本地缓存锁文件安装 → `tsc --noEmit` → 全量 `vitest run`）：

```bash
npm run verify  # 需要已预备的 npm 缓存；缺失时离线失败
```

打真实端点（会往真实群发卡片，必须显式确认）：

```bash
export FEISHU_E2E_REAL=1
export FEISHU_APP_ID=cli_xxx FEISHU_APP_SECRET=xxx FEISHU_CHAT_ID=oc_xxx
npm run smoke
```

`npm run smoke` 逐项打 PASS/FAIL 并以退出码收口，覆盖：`cardkit_create` →
`send_card_to_chat` → 打字机三帧（间隔 ≥450ms，守卡级频控）→ 全量更新（面板）→
关流式定稿（页脚）→ 原生文本兜底；可选 `FEISHU_DOMAIN=lark`、
`FEISHU_ANCHOR_MESSAGE_ID=om_xxx`（多验一次 reply 锚定）。

离线单测跑在假传输上，验证的是**语义**；真实端点行为（200850 / 300317 /
200937 / 27000 字节预算）只有 `npm run smoke` 能确认，两者不可互相替代。

Hermes 侧多一个 Python 薄壳：

```bash
cp -r python/hermes-plugin ~/.hermes/plugins/lsp-feishu
hermes plugins enable lsp-feishu && hermes gateway restart
export LSP_HERMES_URL=ws://127.0.0.1:7811   # 平台侧启用 hermes runtime
```

## 支持的 agent

| agent | 接入 | 回答粒度 | 状态 |
|-------|------|---------|------|
| Codex | `codex app-server`（JSON-RPC / stdio） | token | 已实现 |
| dsh（DeepSeek Harness） | `dsh --profile sdk`（JSON-RPC / stdio） | 整条消息 | 已实现 |
| Hermes | Python 插件（`kind: platform`）+ 钩子 | token | 已实现（真机待验） |
| Claude | Claude Agent SDK | token | 接口已定，未实现 |
| OpenClaw | Gateway WS RPC | 待查 | 接口已定，未实现 |

新增一个 agent = 实现 `src/runtime/types.ts` 的 7 个动词 + 能力声明；核心代码
不改。能力差异（无 token 流、无中断、无计划）由核心按声明降级，而不是报错。

## 文档

- [`docs/runbooks/f2-credentials.md`](docs/runbooks/f2-credentials.md) — F2 凭证注入、真实按钮验收与离线门禁边界

- [`docs/design/00-overview.md`](docs/design/00-overview.md) — 终态、范围、架构、ADR
- [`docs/design/01-protocol.md`](docs/design/01-protocol.md) — LSEP/2 协议（对外契约）
- [`docs/design/02-engine.md`](docs/design/02-engine.md) — 状态机、定时器、守卫、降级
- [`docs/design/03-runtimes.md`](docs/design/03-runtimes.md) — agent 接口、能力矩阵、各接入方接线
- [`docs/design/04-session.md`](docs/design/04-session.md) — 入站、路由、交互闭环、部署契约
- [`docs/design/05-card-schema.md`](docs/design/05-card-schema.md) — 卡片 Schema、主题、字节预算
- [`docs/design/06-knowledge-freeze.md`](docs/design/06-knowledge-freeze.md) — CardKit 怪癖与事故档案
- [`legacy/python/`](legacy/python/README.md) — 冻结的旧 Python 实现（对照 oracle）

## 设计纪律

1. **可靠性第一**：与飞书的交互不能出问题 > 功能 > 优雅；卡片失败一律原生文本
   兜底，消息永不丢。
2. **协议先行**：协议是对外契约，先改文档与类型再改实现。
3. **知识冻结**：每条怪癖都要有来源和对应断言，不靠记忆。
4. **agent 零感知**：agent 差异只能出现在 `src/runtime/`。
5. **版本号冻结 0.0.1**（ADR D10）：只由维护者明示变更。

## License

MIT
