# 02 · 编排引擎 — 状态机、守卫与降级

> 实现：`src/engine/{state,guards,settings,engine}.ts`。守卫表是纯函数，
> 每条转移恰好一个所有者（`GUARD_OWNERS`，冻结）。

## 1. 回合状态机

```
IDLE ──turn.start──▶ CREATING ──create+send ok──▶ STREAMING ──answer.final──▶ SEALING ──ok──▶ SEALED
                        │                          │  ▲                          │fail
                        │ create/send fail         │  └── interaction.resolved ──┐│
                        ▼                          ▼                            │▼
                   SEALED(fallback)          PAUSED(interaction) ──超时───────┘ SEALED(fallback)
```

`IDLE` 不是枚举值：`chatBox.turn === null`。

| 状态 | 进入 | 允许的消费 |
|------|------|-----------|
| `CREATING` | `turn.start` 受理 | 帧暂存（队列即幂等屏障）；建卡失败 → `SEALED(fallback)` |
| `STREAMING` | 建卡 + 发表成功 | 流事件；`answer.final` → `SEALING`；`interaction.requested` → `PAUSED` |
| `PAUSED` | 交互受理（回合卡保持流式） | `interaction.resolved` → `STREAMING`；超时 → `SEALING`（真落定） |
| `SEALING` | final / 超时 / 看门狗 | ① answer 终值〔致命〕→ ② 关流式+页脚+面板收口〔装饰性〕 |
| `SEALED` | 定稿完成 | 终态；60s 冷却后 GC 回收 |

**定稿两步的铁律**：第一步失败 = 降级（`seal_failed`，帧回 fallback，接入方原生
兜底）；第二步失败**只告警**——答案已经送达，上抛会导致重复投递。

## 2. 正交接降级态（chat 级）

```
OK ──任意卡片 API 失败──▶ DEGRADED ──冷却期满──▶ RECOVERING ──成功──▶ OK
                                                └──失败──▶ DEGRADED
```

- 冷却：限频 `99991400` → 60s，其他 → 30s（`degradeCooldownRateLimitSec /
  degradeCooldownOtherSec`）。
- 冷却期内零 API：所有帧直接 `degraded` 回执，接入方走原生。
- 冷却期满**下一帧即静默探测**（不额外发探针请求）。
- 降级是 chat 级不是回合级：同一 chat 后续回合仍可恢复。

## 3. 并发模型

1. **chat 内严格串行**：`ChatBox.chain` 是一条 Promise 串行链（替代旧实现的单
   消费者协程）。建卡窗口（0.5~1s 网络挂起）内的帧排队等待，不会触发第二次建卡
   ——这就是「一轮三卡」事故的结构性根治。
2. **跨 chat 完全并行**：不同 chat 的链互不阻塞。
3. **背压显式**：`pendingMax`（默认 64）为在途帧上限，超出立刻
   `fallback(queue_full:native_delivery)`。背压就是另一种降级。
4. **定时器回调不直接改状态**：只做「武装/让位/入队」，权威复查在串行链内。

## 4. 定时器

| 定时器 | 默认 | 动作 | 来源 |
|--------|------|------|------|
| `watchdogIdleSec` | 300s（60~1800） | STREAMING 静默 → 定稿；PAUSED 静默 → 真落定 | 旧事故：300s 以上的真实静默被 120s 误封 |
| `sessionRenewAgeSec` | 540s（60~590） | 更新前先重开会话 | 旧事故：600s 撞 200850 |
| `panelFlushSec` | 0.2s（0~5） | 改写类面板更新合并；新增行不合并 | 长回合全量上传 ≈1.3MB |
| `clarifyWindowSec` | 1.2s（0~30） | final 后窗口内到达的交互 → PAUSED | finalize 与真终态竞态 |
| `cardTtlSec` | 600s | 空闲孤儿强制收口（活跃回合每帧刷新，不会误杀） | — |
| `gcCooldownSec` | 60s | SEALED 反查窗口保留 | — |
| `gcSweepSec` | 30s | GC 巡检周期 | — |

越界值一律钳制（`normalizeSettings`），不抛异常——配置错误不能阻断消息主链。

## 5. 守卫表

| 事件 × 状态 | 裁决 |
|-------------|------|
| `turn.start` × IDLE | 建卡 |
| `turn.start` × 同 turn_id | 幂等忽略 |
| `turn.start` × 异 turn_id | 旧回合真落定 → 建新卡 |
| `turn.abort` × 活跃 | 标注中止后定稿 |
| `answer.*` × STREAMING | 打字机 |
| `answer.final` × STREAMING | 进澄清窗口（`clarifyWindowSec>0`）或直落定 |
| `answer.*` × CREATING | 暂存（队列） |
| `answer.*` × PAUSED | 只缓冲，零 API |
| `answer.final` × PAUSED | 真落定（缓冲含暂停期内容） |
| `panel.*` × STREAMING | 面板变更 + 合并窗口 |
| `interaction.requested` × STREAMING | PAUSED |
| `interaction.requested` × SEALING(窗口挂起) | PAUSED（窗口命中） |
| `interaction.resolved` × PAUSED | 续流 |
| `interaction.resolved` × 非 PAUSED | 忽略（幂等） |
| `deliver` × 任意 | 旁路静态卡 |
| 任意回合域帧 × 异 turn_id | **fallback**（迟到帧永不误入新卡） |

## 6. 观测

`engine.snapshotHealth(verbose)`：默认只回 `chats_total / active_cards /
degraded_chats` 三个汇总；`verbose` 才给 per-chat 明细（phase、health、
queue_depth、degrade_count、answer_bytes、panel_rows）。默认不外泄 chat 明细，
避免把部署拓扑与业务流量侧写暴露在健康检查里。

生命周期事件（`onLifecycle`）：`chat_degraded` / `chat_recovered` /
`card_sealed_fallback` / `shutdown` / `internal_error`。

## 7. 关停

`engine.close()`：先对活跃卡逐张定稿（`seal_all_on_shutdown`），再清空 chat 表。
定稿失败不影响退出——帧已经 fallback 给接入方，消息不丢。
