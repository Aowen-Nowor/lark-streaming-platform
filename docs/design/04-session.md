# 04 · 会话、入站与部署

> 实现：`src/feishu/edge.ts`、`src/session/router.ts`、`src/cli.ts`。

## 1. FeishuEdge

**入站两条通道，缺一不可**（这是飞书的产品行为，不是我们的设计选择）：

| 通道 | 承载 | 约束 |
|------|------|------|
| 长连接 `WSClient` | 消息事件（`im.message.receive_v1`） | **只支持事件订阅，不支持回调订阅** |
| HTTP 回调 `/v1/feishu/callback` | 卡片按钮（`card.action.trigger`） | 需要公网可达或反代；验签 + 可选解密 |

### 1.1 处理流程（每次都一样）

```
收原始事件 → 去重（message_id，TTL 10min / 4096 条）
          → 群聊 @ 门控（无 mention 直接丢）
          → 文本归一（去 @_user_N 占位）
          → 命令识别（/stop /new /agent，其余转 agent）
          → 立刻返回（3 秒红线），真正处理在后台
```

**为什么必须立刻返回**：飞书长连接要求 3 秒内处理完，否则重推。agent 一轮可能
跑几分钟，把 agent 塞进入站处理链就一定会超时重推，最终变成重复回合。

### 1.2 卡片回调（按钮）

- 验签：`header.token`（v2）或顶层 `token`（v1）必须等于 `verificationToken`；
  未配置 token → 端点恒 **503**（可见的禁用态，不裸奔）。
- 解密：`{"encrypt": "..."}` → AES-256-CBC（`key = sha256(encrypt_key)`，
  `iv = 密文前 16 字节`，PKCS7），失败 → 403，引擎零状态变更。
- 回调命名空间：
  - 停止按钮 → `value.lsp_control = "stop"`；
  - 审批/澄清 → `value.lsp_interaction = allow|deny|select|input|option:<i>`
    + `value.request_id`；
  - v1 澄清卡（`lsp_clarify_action` + `clarify_id`）继续兼容。
- 未命中活动交互（过期/已答/重启）→ 200 忽略 + 一次性把卡写成「已过期」。

## 2. SessionRouter

`chat_id → runtime 名字` 的绑定表（内存）。未绑定用 `LSP_AGENT` 默认值。

| 命令 | 行为 |
|------|------|
| `/agent` | 回显当前 agent |
| `/agent codex` | 切换该 chat 的 runtime（旧会话保留在 agent 侧，不销毁） |
| `/new` | 清空绑定并提示重置（下一次消息按默认 agent 新会话） |
| `/stop` | 中断；runtime 不支持 → 提示 |
| 其他 `/xxx` | 原样转给 agent 自己的命令系统 |

`user.steer` / `user.interrupt` 的能力不足时**降级而不是报错**：steer → 当作
下一轮输入；interrupt → 一条提示（不静默失败）。

## 3. 交互（审批 / 澄清）的闭环

```
agent ──interaction.requested──▶ 引擎（PAUSED）──▶ 独立的交互卡（不回写回合卡）
                                       ▲                    │
                                       │                    ▼
                       interaction.resolved ◀── 卡片按钮 ── 用户
```

- 交互卡是**独立卡**（不是回合卡内嵌）：回合卡保持流式态，交互卡负责提问；
- 答完把交互卡写成终态（已确认 / 已拒绝 / 已过期），零可交互控件——重复点击天然
  无副作用；
- 写卡是装饰性的：失败只告警，绝不上抛（上抛会触发接入方原生重发，答案重复
  投递比卡片停在旧态严重得多）；
- `secret` 类（sudo 口令）**不落卡**：卡片会留在群聊历史和搜索索引里。

## 4. 降级与「消息永不丢」

三层兜底，逐层收紧：

1. 引擎：任何卡片 API 失败 → 该帧回 `fallback/degraded`，chat 进入冷却；
2. runtime / 平台：拿到非 `consumed` 回执 → 用原生文本通道投递（
   `src/cli.ts` 的 `emit` 包装里实现）；
3. 交互卡与页脚这类装饰：失败只告警，不影响内容送达。

## 5. 部署契约

| 项 | 约束 |
|----|------|
| 实例数 | **同一飞书 app 凭证只能一个实例持长连接**（长连接是集群模式、不广播；多实例会有一部分消息永远收不到） |
| 多 chat 扩容 | 要么单实例（当前），要么按 chat 分片 + 每片独立 app 凭证（未实现） |
| 卡片回调 | 必须可从公网到达；只监听 `127.0.0.1` 时需要反代或隧道 |
| 凭证 | `app_secret` / `encrypt_key` / `verification_token` 只经 env 注入，不入库、不落日志（`sanitizeMessage` 兜底） |
| 状态 | 全内存：重启后卡片还在飞书，但会话绑定与在途回合丢失（帧已 fallback） |

## 6. 配置

```bash
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
FEISHU_DOMAIN=feishu            # 或 lark
FEISHU_VERIFICATION_TOKEN=xxx   # 缺省 → 卡片回调端点 503
FEISHU_ENCRYPT_KEY=xxx          # 可选：加密推送
LSP_AGENT=codex                 # 默认 runtime：codex | dsh | hermes
LSP_CALLBACK_PORT=7810          # 卡片回调端口（仅监听 127.0.0.1）
LSP_CODEX_CWD=/path/to/worktree # Codex 的工作目录
LSP_DSH_CWD=/path/to/worktree   # dsh 的工作目录
LSP_HERMES_URL=ws://127.0.0.1:7811  # 设置后才启用 hermes runtime
```

启动：

```bash
npm install
npm run typecheck && npm test
npm run dev        # tsx src/cli.ts
```

Hermes 侧：

```bash
cp -r python/hermes-plugin ~/.hermes/plugins/lsp-feishu
hermes plugins enable lsp-feishu
hermes gateway restart
```

## 7. 待接线（已登记，不在本轮）

| 项 | 说明 |
|----|------|
| 附件入站 | 图片/文件目前只传 `text`；需按 `message_type` 下载并落 `attachments[]`（`Attachment.ref`） |
| 产物出站 | `artifact` 事件目前只渲染通告行；需调 IM 上传接口把文件发出去 |
| 线程/话题路由 | `thread_id` 已进信封，但当前仍按 chat 单会话；话题级会话待接 |
| 多实例分片 | 见 §5 |
