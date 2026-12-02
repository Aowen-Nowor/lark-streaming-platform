# 01 · 协议 LSEP/2

> 两个方向、一个信封。**类型事实源**：`src/protocol/types.ts`；
> **校验事实源**：`src/protocol/validate.ts`。本文与代码不一致时以代码为准并
> 立刻修文档（阶段门禁）。

协议是**对外契约**：第三方只凭本文就要能实现一个 runtime，不需要本仓库代码。

## 1. 版本

- 当前 `v: 2`。
- 校验接受 `v` 缺省 / `1` / `2`：v1 帧是 v2 出站子集，兼容期不拒绝。
- 破坏性变更 → v3；新增可选字段不升版本。

## 2. 出站信封（runtime → 平台）

```json
{
  "v": 2,
  "event": "answer.delta",
  "frame_id": "f_42",
  "chat_id": "oc_abc",
  "turn_id": "t_1",
  "ts": 1767000000123,
  "payload": { "delta": "流式增量" }
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `event` | 是 | 见 §3 |
| `frame_id` | 是 | 帧唯一标识；回执按它关联 |
| `chat_id` | 是 | 飞书 chat id |
| `turn_id` | 除 `deliver` 外必填 | 回合标识；跨回合迟到帧一律 fallback |
| `seq` | 否 | runtime 侧回合内单调序号（乱序诊断） |
| `payload` | 是 | 事件载荷 |

**回执**：`{ "v": 2, "event": "frame.ack", "payload": { "frame_id", "verdict" } }`，
`verdict` = `consumed | fallback | degraded`。红线：**每帧恰好一个回执**；
`fallback/degraded` 的帧由调用方用原生通道兜底——消息永不丢由两侧共同保证。

## 3. 出站事件

### 3.1 回合

| 事件 | payload | 说明 |
|------|---------|------|
| `turn.start` | `{ reply_to?, title? }` | 开回合（建卡）；同 `turn_id` 幂等 |
| `turn.abort` | `{ reason? }` | 主动中止；卡标「已停止」 |
| `turn.ended` | `{ reason, detail? }` | `completed / aborted / blocked / error / max_turns` |
| `answer.final` | `{ text, model? }` | 终值（仍支持；新 runtime 建议同时发 `turn.ended`） |

### 3.2 回答与推理

| 事件 | payload |
|------|---------|
| `answer.delta` | `{ delta }` |
| `answer.snapshot` | `{ text }` |
| `reasoning.delta` | `{ text }`（面板思考行） |
| `reasoning.end` / `thinking.round.end` | `{ round?, duration_ms? }` |

**粒度协商**：不是所有 agent 都给 token 增量（dsh 只给整条消息，见
`03-runtimes.md`）。runtime 用 `capabilities.answerStream` 声明
`token | message | final`；核心按声明决定打字机 / 节流整段替换 / 只在终值上卡。

### 3.3 面板

| 事件 | payload | 渲染 |
|------|---------|------|
| `tool.start` / `tool.updated` | `{ id?, tool, preview?, status? }` | 工具行（running） |
| `tool.end` | `{ id?, tool, duration_ms?, output_preview?, status? }` | 工具行（耗时/结果） |
| `file.changed` | `{ path, action, additions?, deletions? }` | 文件行 |
| `plan.updated` | `{ steps: [{ id, title, status }] }` | 计划行（原地改写） |
| `subagent.started` / `.finished` | `{ id, role?, goal?, status?, summary? }` | 子代理行 |
| `interim` | `{ text }` | 中途播报行（优先被裁剪） |
| `notice` | `{ level: info\|warn\|error, text }` | 通告行 |

### 3.4 元信息

| 事件 | payload | 渲染 |
|------|---------|------|
| `usage` | `{ input_tokens, output_tokens, total_tokens?, reasoning_tokens? }` | 页脚 |
| `compaction` | `{ before_tokens?, after_tokens?, reason? }` | 通告行 |
| `artifact` | `{ kind, ref, name?, mime? }` | 通告行（上传接线见 04-session） |

### 3.5 交互

| 事件 | payload |
|------|---------|
| `interaction.requested` | `{ interaction: Interaction }` |
| `interaction.resolved` | `{ request_id, choice?, text? }` |

```ts
interface Interaction {
  id: string;
  kind: "clarify" | "approval" | "secret";
  title?: string;
  question: string;
  detail?: string;            // 审批：命令原文
  options?: { id: string; label: string }[];
  multi_select?: boolean;
  free_text?: boolean;
  timeout_sec?: number;
}
```

- `kind: "secret"` **永不落卡**（口令会留在群聊历史与搜索索引里）：引擎回
  `fallback(secret_requires_private_flow)`，由宿主走私聊或拒绝。
- 超时/无应答 = **fail-closed（拒绝）**，与各方 agent 的默认姿态一致。

### 3.6 回合外投递

`deliver` 旁路回合状态机：一次性静态卡，`{ text, title?, footer:{ job_id? } }`。
`job_id` 渲染为溯源行（cron 家族识别）。

兼容别名：`clarify.request` / `clarify.answer` 仍被接受（v1 澄清卡），内部映射到
`interaction.*`。

## 4. 入站 intent（平台 → runtime）

```json
{ "v": 2, "intent": "user.message", "frame_id": "in_1", "chat_id": "oc_abc",
  "message_id": "om_9", "sender_id": "ou_x", "thread_id": "omt_1",
  "text": "帮我看看这个报错", "reply_to": "om_8" }
```

| intent | 载荷 | 说明 |
|--------|------|------|
| `user.message` | `text`, `attachments[]`, `reply_to?`, `thread_id?` | 归一化后的用户输入 |
| `user.command` | `command: { name, args }` | `/stop` `/new` `/agent` 由平台处理，其余原样转 agent |
| `user.steer` | `text` | 运行中追加；不支持 → 降级为下一轮输入 |
| `user.interrupt` | — | 中断；不支持 → 平台回「该 agent 不支持中断」 |
| `interaction.response` | `interaction: { request_id, choice?, text? }` | 卡片回调 |

## 5. 飞书侧的硬约束（决定实现形状）

1. **长连接 3 秒内必须应答**，否则平台重推 → Edge 只做解析/去重/入队，立刻
   返回；agent 跑多久无关。
2. **长连接是集群模式、不广播** → 同一 app 凭证只能有一个实例持连接（部署契约，
   见 `04-session.md`）。
3. **新版 `card.action.trigger` 支持长连接（仅企业自建应用）** → 后台「事件订阅」
   选长连接接收 `im.message.receive_v1`；另在「回调配置」选长连接并订阅
   `card.action.trigger`，无需公网 IP、域名或内网穿透。HTTP 端点
   （`POST /v1/feishu/callback`）保留为后台选择 webhook 的应用的备用入口，
   验签 `verification_token` + 可选 `encrypt_key` 解密；未配 token 时端点恒 503。
   老版 `card.action.trigger_v1` / message card return 仍只能走 HTTP。
   长连接回调同样须在 3 秒内处理；每个应用最多 50 条长连接。
4. **消息可能重推** → 按 `message_id` 去重（TTL 10 分钟，上限 4096 条）。

### R2 · 交互选项归一

Card 2.0 的选项按钮已携带 `lsp_interaction=option:<序号>`；下拉控件携带
`lsp_interaction=select`，选择序号单独位于 `action.option`。Edge 必须把后一种
归一成同一 `choice=option:<序号>`（包括序号 `0`），不能把字面量 `select` 交给
runtime。测试应从渲染产物提取 callback value，再经过实际 SDK dispatcher / Edge；
这只能证明本地协议衔接，不代表真实客户端已经点击成功。
