# 03 · Runtime 接入契约与能力矩阵

> 实现：`src/runtime/`。**核心不认任何 agent 名字**（`00-overview` §3 红线 2）；
> agent 差异全部收在本层与能力声明里。

## 1. 接口：7 个动词

```ts
interface AgentRuntime {
  readonly name: string;
  capabilities(): Capabilities;
  openSession(chatId: string, threadId?: string): Promise<void>;
  send(input: InboundEnvelope): Promise<void>;         // 用户输入
  steer(chatId: string, text: string): Promise<void>;  // 运行中追加
  interrupt(chatId: string): Promise<void>;            // 中断当前回合
  respondInteraction(requestId: string, resolution: { choice?: string; text?: string }): Promise<void>;
  close(): Promise<void>;
}
```

不支持的能力**抛 `UnsupportedCapability`**，不静默忽略：`SessionRouter` 据此把
`user.steer` 降级成下一轮输入、把 `user.interrupt` 变成一条「该 agent 不支持
中断」的提示。

## 2. 能力声明

```ts
interface Capabilities {
  answerStream: "token" | "message" | "final";
  reasoning: boolean;
  toolEvents: boolean;
  toolArgs: "full" | "preview" | "none";
  fileChanges: boolean;
  plan: boolean;
  subagents: boolean;
  interaction: { approval: boolean; question: boolean; secret: boolean };
  interrupt: boolean;
  steer: boolean;
  usage: boolean;
  compaction: boolean;
  attachments: "native" | "path" | "none";
  resume: boolean;
}
```

**核心按能力降级，而不是假设**：缺 `reasoning` 就少一行思考、缺 `plan` 就少计划
行、缺 `interrupt` 就把停止按钮变成提示。任何一项缺失都不允许影响主链路。

`answerStream` 是关键落差项：`token` = 逐字打字机；`message` = 每条消息整段替换
（复用面板 0.2s 合并节流）；`final` = 只在终值上卡。

## 3. 能力矩阵（2026-12 官方文档核对）

| 维度 | Codex | dsh（DeepSeek Harness） | Hermes | Claude Agent SDK | OpenClaw |
|------|-------|--------------------------|--------|------------------|----------|
| 接入面 | `codex app-server`（JSON-RPC / stdio） | `dsh --profile sdk`（JSON-RPC / stdio）；另有 ACP 与 in-process 插件 | Python 插件（`kind: platform` + 钩子） | `@anthropic-ai/claude-agent-sdk` | Gateway WS RPC |
| 回答粒度 | token（`item/agentMessage/delta`） | **整条消息**（`session.event` 是已提交事件，`assistant/message` 是每次模型调用的完成锚点） | token（`on_stream_delta`，需流式开启） | token（`includePartialMessages`） | 待查 |
| 推理 | 有（reasoning item） | 有（在 `assistant/message` 内） | 有（需 `plugins.stream_reasoning_deltas`） | thinking 块 | 待查 |
| 工具 | command / mcp / web search item | `tool/call` + `tool/result` | `post_tool_call`（名称/参数/结果/时长/状态） | `tool_use` + `input_json_delta` | 待查 |
| 文件变更 | `file_change` item | `workspace/changes` | 未确认 | 由工具结果体现 | 待查 |
| 计划 | plan 更新 item | `todo/write`、`plan/mode` | 未确认 | 未确认 | 待查 |
| 子代理 | `sourceKinds: subAgent*` | `subagent.started/finished` | `subagent_start/stop` | `parent_tool_use_id` | 待查 |
| 审批 / 提问 | 有（server request） | `approval/request`、`user-question/ask`（需 initialize 显式开启，fail-closed） | `on_human_input_request`（sudo/clarify/approval） | 权限回调 | approvals RPC |
| 中断 | `turn/interrupt` | **SDK 无 cancel**（弃回合靠关进程）；ACP 有 `session/cancel` | 有（`agent_loop_stopped` 观测 + 会话中断） | 有 | `agent.wait` 可返回 `superseded` |
| Steering | `turn/steer` | **无** | 未确认 | 运行中发消息 | 待查 |
| 用量 | `turn/completed.usage` | `assistant/message` 上的 usage | `post_api_request.usage` | `ResultMessage` | 待查 |
| 压缩 | `contextCompaction` item | `compaction/*` | `post_compaction` | `compact_boundary` | 待查 |
| 稳定性 | 稳定（官方嵌入面） | **Developer Preview**，官方明示破坏性变更 | 插件契约按行为兼容 | 稳定 | 插件 API 标注 experimental |

「待查」= 未读到可靠文档，不在此臆测；补上后同步本表与实现。

## 4. 各接入方接线

### 4.1 Codex（已实现：`src/runtime/codex.ts`）

- 子进程 `codex app-server`（stdio JSONL），握手 `initialize` → `initialized`；
- `thread/start`（或 `thread/resume`）→ `turn/start`；中断 `turn/interrupt`；
  追加 `turn/steer`；
- 事件：`item/agentMessage/delta` → `answer.delta`；`item/*` → 工具/文件行；
  `turn/completed` → `usage` + `turn.ended`；
- **审批/提问的方法名未在官方文档给出**，所以所有 server→client 请求一律
  fail-closed 拒绝（与 Codex 默认审批姿态一致），映射点留在
  `CodexRuntime` 的 `onServerRequest`，拿到真实方法名后补（见 §6 V5）。

### 4.2 dsh（已实现：`src/runtime/dsh.ts`）

三条官方路径与取舍：

| 路径 | 能力 | 结论 |
|------|------|------|
| `--profile sdk`（JSON-RPC stdio） | `session/prompt/query/resume/wait`、`session.event`、`session.status`、`subagent.*`、可选 `approval/request` + `user-question/ask` | **主路径**（已实现）：`answerStream="message"`、`interrupt=false`、`steer=false` |
| `--profile acp` | 多 `session/cancel`、`session/request_permission` | 需要中断时切这条（未实现） |
| in-process Cordis 插件（TS） | `agent/assistant-stream` 给 token 增量，且有 cancel/steer | 体验最好但耦合最深；**暂不做**，作为可选项登记 |

**决策（本轮）**：先走 SDK 主路径，因为它是最稳的官方嵌入面且不需要嵌进 dsh
进程。代价是卡片整段替换、没有中断按钮——用户在卡片上会看到停止按钮变灰/提示。
若后续实测「整段替换」体验不可接受，再上 in-process 插件（那时 `answerStream`
升级为 `token`、`interrupt` 为 `true`，核心代码不用改）。

审批/提问：`initialize` 时显式打开 `approvalRequests` 与
`capabilities.userQuestions`；服务端请求到达时生成 `interaction.requested` 卡片，
用户点击后回 `{ outcome: "allowed-once" | "rejected" }`（只有这两个是 dsh 认的
结果；超时按 fail-closed）。

### 4.3 Hermes（已实现：`python/hermes-plugin` + `src/runtime/hermes.ts`）

Hermes 的插件是**进程内 Python**（`register(ctx)`），无法用 TS 替代，所以拆成两侧：

```
飞书 → 平台 → 引擎/路由器 ──WS──▶ Python 壳 ──▶ Hermes agent
                          ◀── LSEP/2 事件 ──
```

- 壳在 Hermes 里注册一个 `kind: platform` 的平台适配器：Hermes 把壳当成「一个
  平台」，入站 `handle_message()`，出站 `send()`；
- 细粒度事件（token 增量、工具、推理、审批、子代理、用量）走插件钩子
  （`on_stream_delta` / `post_tool_call` / `on_human_input_request` / …）；
- 壳**不连飞书**：飞书凭证只在平台侧，Hermes 壳监听 `LSP_PLATFORM_URL`，由平台连接。

**两个必须在真机验证的点**（§6 V1/V2）：平台插件出站面是否够承载流式；
Hermes 内置 Feishu 平台与本插件同名的注册冲突。

### 4.4 Claude（未实现）

`@anthropic-ai/claude-agent-sdk` 的 `query()` + `includePartialMessages` 给
`text_delta`，`tool_use` + `input_json_delta` 给工具，`ResultMessage` 给用量。
能力预期 `answerStream="token"`、`interrupt=true`。**未写代码**：接口已定，
实现是机械映射，等 R3 连同真实 SDK 一起接线（避免写出未验证的适配层）。

### 4.5 OpenClaw（未实现）

按官方建议走 Gateway WS RPC（外部应用路径，而非插件 SDK）：`agent` 启动、
`agent.wait` 等终态、`sessions.*` 维持会话、订阅事件族。事件目录与 approvals
RPC 细节**未读到**（§6 V3），因此不臆造映射。

### 4.6 R3 Claude / OpenClaw 集成评估（本轮不新增 runtime）

**已有接入面**：`AgentRuntime` / `BaseRuntime`（`src/runtime/types.ts`）固定
`openSession`、`send`、`steer`、`interrupt`、`respondInteraction`、`close` 和
`capabilities()`；`RuntimeContext` 提供 `emit`、`newTurnId`、时钟与日志。所有出站
内容必须是 LSEP/2 `OutboundEnvelope`，并经 `ctx.emit` 进入 `createSafeRuntimeEmit`
和 `StreamingEngine`，以便消费失败统一聚合原生文本。`SessionRouter` 已按能力处理
steer / interrupt 降级；`src/cli.ts` 通过 runtime map 注册实例、选择默认项并在关停时
调用 `close()`。因此两种接入都不需要改 engine、render、transport 或协议。

**Claude 最小实现建议**：新增 `src/runtime/claude.ts`，通过
`@anthropic-ai/claude-agent-sdk` 的 `query()` 消费 `includePartialMessages` 流；按
chat 绑定 SDK session，并为每次输入分配一个 turn id。`text_delta` 映射到
`answer.delta`，可识别的 `tool_use` 先发 `tool.start`，完整参数再发
`tool.updated` / `tool.end`，`ResultMessage` 映射用量和终态。将 SDK 的权限回调挂到
`interaction.requested`，以 request id 保存待决回调，再由 `respondInteraction()`
返回结果；除非 SDK 给出受约束、可验证的秘密值回调，不声明 `interaction.secret`。
首次实现只在包版本固定后确认 query/session 的续接、steer 和取消语义：未证明可靠前
分别声明 `resume`、`steer`、`interrupt` 为 false，并沿用 `BaseRuntime` 的不支持路径。
推理 / thinking / 子代理等能力也只在实际事件可区分且有 fixture 后开放；不从工具输出
文本猜测。注册只需在 `src/runtime/index.ts` 导出、`src/cli.ts` 加入 runtime map 和
默认项选择，然后按能力矩阵补一条 CLI 配置。

**OpenClaw 最小实现建议**：新增 `src/runtime/openclaw.ts`，作为 Gateway 外部 WS RPC
客户端，以 chat 映射 `sessions.*` 会话，通过 `agent` 发起、`agent.wait` 等待终态，
并仅消费已确认的 Gateway 事件。当前 `spawnJsonRpc()` 是 stdio JSON-RPC，Hermes WS
消息又是本仓库自己的壳协议；二者都不能直接当成 Gateway 客户端。先从 Gateway 文档
确认握手 / 认证、事件名与 payload、请求关联、断线后状态恢复和 approvals RPC（§6 V3），
再决定最小 WS transport。协议未确认时保持 `answerStream="final"`、无交互 / steer /
interrupt 等保守能力；只有真实 delta、取消和审批的 RPC 语义通过回归夹具后才逐项提升
能力，不依赖 experimental 插件 API。

**共同测试策略**：不在离线测试中启动 Claude、OpenClaw、调用云 API 或使用用户凭证。
给 runtime 注入最窄的 SDK / WebSocket port，并用 fixture 驱动握手、事件、终态、拒绝、
断线和重复消息；断言每个帧的 chat / turn / event / payload、单次定稿、能力降级和
`close()` 清理。另用 `SessionRouter` 覆盖 steer 与 interrupt 的能力分支，并让 runtime
输出经过安全 emit 接入假 transport 的 engine boundary，验证 fallback 不丢最终正文。
OpenClaw 的 wire fixture 应以已核对的官方协议为准；在 §6 V3 关闭前只测试可独立确认的
启动失败与 fail-closed 行为，不为未知事件编造成功路径。

## 5. 新增一个 runtime 的最小步骤

1. `src/runtime/<name>.ts`：继承 `BaseRuntime`，实现 7 个动词 + `capabilities()`；
2. 每次 emit 前用 `parseOutbound()` 自检（或直接构造符合 §01 的信封）；
3. 对 `fallback/degraded` 回执**必须**用原生通道兜底（消息永不丢）；
4. 在 `src/cli.ts` 注册；在 `test/` 加一个用假 stdin/stdout 的映射测试；
5. 回填本文件 §3 矩阵。

## 6. 验证清单（未结项，按顺序）

| # | 事项 | 影响 | 状态 |
|---|------|------|------|
| V1 | Hermes 平台插件出站面能否承载流式（`send` 之外是否有增量/编辑） | 决定 token 流是否只能靠钩子 | 待真机 |
| V2 | Hermes 内置 Feishu 平台与 `lsp_feishu` 的注册冲突 | Hermes 可用性 | 待真机 |
| V3 | OpenClaw Gateway 事件族与 approvals RPC 细节 | 该 runtime 的能力矩阵 | 待文档 |
| V4 | Claude SDK 权限回调与 thinking 增量细节 | 审批卡与推理行 | 待文档 |
| V5 | Codex app-server 审批/提问的方法名 | 审批卡接线 | 待文档 |
| V6 | dsh `session.event` 的实际帧粒度（是否含 step 内增量） | 是否能做得比「整段替换」更细 | 待真机 |
| V7 | dsh in-process 插件的工程代价（是否需要 fork dsh） | 是否升级 `answerStream`/`interrupt` | 待评估 |
