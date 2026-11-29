# 06 · 知识冻结 — 生产伤疤 → 规范与验收基线

> 来源：hermes-lark-streaming v2.1.x（862 测试生产验证）与本平台 0.0.1 Python
> 实现（已冻结在 `legacy/python/`）。本文把「代码里的伤疤」当作**不可再犯的
> 约束**；每条都对应 TypeScript 实现与测试断言，不许靠记忆改写。
>
> 新增/修改错误码或怪癖时，必须同时改：本文件、`src/transport/errors.ts`、
> `test/transport.test.ts`（阶段门禁）。

## 1. CardKit 平台怪癖表

| # | 怪癖 | 实证 | 现实现对策 |
|---|------|------|-----------|
| Q1 | **300317** sequence 冲突：并发/重试导致序列错位 | 真火 s98：同号重放必拒、跳号允许 | `src/transport/seq.ts`：`seq+1` 自愈重发，上限 3；不上浮为 verdict 变化 |
| Q2 | **200850** 流式会话过期：寿命 ~10min | 11-07 12:01 建卡 → 12:11:08 撞线（600s 整） | 540s 龄主动重开（主流程）+ 撞线自愈重开（兜底） |
| Q3 | 建卡窗口挂起：create + send ≈0.5–1s | 10-12 14:30「几点了」一轮 3 卡 | CREATING 态 + per-chat 串行链即幂等屏障 |
| Q4 | **429** 限频：冷却 60s | 生产常量 | chat 级降级冷却 60s（`02-engine` §4） |
| Q5 | 卡片字节上限 | 生产实测安全值 27_000；官方 30KB 口径与实体卡实测不符（create/stream/update 到 100KB 仍接受） | 渲染边界裁剪 + 上传前预检（`05-card-schema` §6） |
| Q6 | 长静默 ≠ 死回合：上下文压缩可静默 300s+ | 11-08 16:05：16:00:33 压缩 → 16:05:01 被 120s 看门狗误封 | 看门狗默认 300s（60~1800 可配） |
| Q7 | 面板改写洪峰 | 499s 回合 35 次工具 ≈70 次全量上传 ≈1.3MB | 0.2s 尾沿合并（新增行不合并） |
| Q8 | 通知行长度 | 实测最长 ~359 字符 | 协议化后 `notice` 无长度问题；渲染截断 600 |
| Q9 | 工具行去重 `(×N)` | 前代 `strip_dedup_suffix` | 事件化后由面板行 id 归并（语义不变） |
| Q10 | reply 锚定失败：群聊 reply 偶发不可用 | 真火：伪锚点报 99992354 | **只有确定性失效码**才换通道直发；传输结果未知一律降级（否则双卡竞速） |
| Q11 | **200937** 卡级频控「card updated too frequently」 | 2026-11-20 真火：并发同元素竞速触发 | 算瞬态但按限频退避 1/3/6s，与 99991400 分道 |
| Q12 | `settings` 与 `batch_update` 端点返回 HTTP 404 | 真火（#14） | 关流式/重开/写页脚全部走全量 `cardkit_update` |

## 2. 竞态事故档案

| 日期 | 事故 | 根因 | 现守卫 |
|------|------|------|--------|
| 10-11 23:13 | 孤儿卡 | 建卡窗口内并发帧各自看到「无活跃卡」 | CREATING + 串行链 |
| 10-12 14:30 | 一轮提问 3 张卡 | 同上（多 lane 亚秒级齐发） | per-chat 串行队列 |
| 11-07 12:01 / 15:08 | 长回合打字机中断 | 流式会话 600s 寿命 | 540s 主动重开 + 撞线自愈 |
| 11-08 16:05 | 活跃回合被误封 | 看门狗 120s 过激 | 300s 默认 |
| （持续） | 消息丢失风险 | 卡片 API 失败路径 | 永不丢帧：`fallback/degraded` + 原生兜底 |

## 3. 性能守恒

| 优化 | 语义 | 落点 |
|------|------|------|
| OPT-1a | 面板尾沿合并 0.2s，新增行即时 | `engine` 的 `flush` 定时器 |
| OPT-1c | 上传前字节预检，省一次注定 200860 的往返 | `src/transport/budget.ts` |
| OPT-2 | 流式 markdown 卫生化 | `src/render/md.ts` |
| OPT-4 | answer 终值等值跳过 | `engine.streamAnswer` 比较缓冲 |
| OPT-5 | 精确串缓存 | 当前未做（渲染足够快）；实测有压力再加 |

## 4. 行为验收基线（可执行断言，见 `test/`）

**生命周期**
- 全回合：turn.start → 流式 → 定稿，ack 全程 consumed，一回合一卡
- `turn.start` 同 turn_id 幂等：不重复建卡
- 新 turn 打断旧回合：旧卡先定稿（close_streaming 记 1 次）再建新卡
- 回合外 deliver：静态卡、不影响活跃回合、`job_id` 溯源

**竞态**
- 跨回合迟到帧 → fallback（永不误入新卡）

**交互**
- `interaction.requested` → PAUSED；`interaction.resolved` → 续流 + 卡置终态
- 未知 requestId → 不写卡（一次性过期语义）
- `secret` 类 → fallback（不落卡）

**降级**
- 建卡失败 → 该帧 fallback + chat 降级；后续帧 degraded
- 冷却期满下一帧即探测成功 → 回 OK
- 200850 / 300317 自愈路径

**渲染**
- 三产物形态、裁剪三档顺序、markdown 卫生化、交互卡三态、元素上限

**观测**
- health 默认只回汇总；`verbose` 才给明细

## 5. 未结项（需要真环境）

| 项 | 说明 |
|----|------|
| L3 真火验收 | `legacy/python/scripts/e2e_real.py` 是旧脚本；TS 版真火脚本待写（R2） |
| `<at>` 标签真实渲染 | 已默认剥离；若要支持 @人需真机确认渲染与权限 |
| uuid 去重 | 已补：每次逻辑投递生成一次 `uuid`，所有重试复用；send 走 query param，reply 走 body，单测覆盖 |
| 200937 真火退避 | mock 已覆盖，真机退避曲线待测 |

## 6. 飞书回调订阅结论纠正（2026-11-29）

- **旧结论**：「长连接不支持回调订阅，卡片按钮必须走 HTTP 回调地址」。
- **错在哪**：把老版 `card.action.trigger_v1` / message card return 的限制
  错套到了新版 `card.action.trigger`，也忽略了后台「事件订阅」与「回调配置」
  是独立两处配置。
- **新结论**：企业自建应用可在「事件订阅」选长连接接收 `im.message.receive_v1`，
  另在「回调配置」选长连接并添加 `card.action.trigger`。无需公网 IP、域名或
  内网穿透；HTTP 端点保留为后台选 webhook 的应用的备用入口。老版回调仍只能
  走 HTTP。长连接回调须在 3 秒内处理，集群模式不广播，每应用最多 50 条连接；
  本项目因状态在内存，仍要求同一 app 凭证单实例持连接。
- **来源**：飞书官方 [Receive callbacks through websocket](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/callback-subscription/configure-callback-request-address)；
  本地 `@larksuiteoapi/node-sdk` **1.77.0** 的 `types/index.d.ts`：
  `WSClient.start(params: { eventDispatcher: EventDispatcher }): Promise<void>`，
  另有用于 webhook 的 `CardActionHandler`。
- **SDK 代码核查**：`DataCache.mergeData` 按 seq 拼接分片并 JSON.parse，原样返回
  `{ schema, header, event }`；`WSClient.handleEventData` 对 type=event 的帧调用
  `EventDispatcher.invoke(mergedData, { needCheck: false })`；其 `RequestHandle.parse`
  将 v2 对象按 `{ ...rest, ...header, ...event }` 展平后交给注册 handler。
  因此 WS handler 应读顶层 `action` / `operator` / `context.open_chat_id`，
  HTTP 原始体仍读 `event.*`。SDK 等 handler 完成后才发送 ACK，Edge 必须后台
  处理交互和控制，不等待业务 Promise。`test/edge.test.ts` 覆盖真实 SDK 分片分发、
  展平解析、未完成业务下的 ACK 以及 HTTP 备用入口回归。
