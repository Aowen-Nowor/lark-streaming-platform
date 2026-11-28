# 05 · 渲染层 — 卡片 Schema 与主题

> 渲染是纯函数：`render(state: RenderState, theme: Theme) → CardKit JSON`。
> 无 IO、无时钟、无随机——同输入恒同输出。
>
> 实现：`src/render/{state,theme,md,elements,streaming,clarify,static}.ts`；
> 测试：`test/render.test.ts`。

## 1. 定位

**不用飞书 template_id 变量卡**：流式要求实体卡（entity-based），变量卡装不下
流式会话。模板定义 = 本 Schema + 渲染函数；换品牌只换 `Theme`，不碰渲染代码。

## 2. 卡片结构

```
┌──────────────────────────────────────────┐
│ panel   状态面板（懒渲染：无行则整块不存在） │
│   · 面板标题（活动描述 · 总耗时）           │
│   · thinking 行（按轮）                    │
│   · tool 行（官方图标 + 状态/耗时）         │
│   · file / plan / subagent / interim / notice │
├──────────────────────────────────────────┤
│ answer  流式 markdown 正文                 │
├──────────────────────────────────────────┤
│ [Stop]  停止按钮（仅流式中）                │
├──────────────────────────────────────────┤
│ footer  页脚（定稿后）：耗时/模型/上下文/用量/任务 id/中止原因 │
└──────────────────────────────────────────┘
```

| 槽位 | 内容 | 流式行为 |
|------|------|----------|
| `panel` | 结构化行（`PanelRow[]`） | 懒渲染；新增行即时可见，改写类走 0.2s 合并 |
| `answer` | markdown | `cardkit_stream_element` 打字机；等值跳过 |
| `stop` | 顶层 `button`（`lsp_control=stop`） | 只在流式卡上出现 |
| `footer` | 一次性 kv 页脚 | 定稿时随全量写回插入，重复定稿不重放 |

**交互卡是独立卡**（不是回合卡内嵌）：`clarify` / `approval` 走
`renderInteractionPending` / `renderInteractionSettled`，见 §5。

## 3. 主题 token

| token 组 | 内容 |
|----------|------|
| `toolIcons` | 工具名 → `{ token, color }`（官方标准图标） |
| `toolTitles` | 工具名 → 展示标题（缺省用工具名本身） |
| `text` | 文案表（`[en, zh]` 双值，渲染时同时写 `content` 与 `i18n_content`） |
| `panelTitleDefault` | 面板默认标题 |
| `reasoningLevel` | 页脚推理等级（空 = 跳过该字段） |

`DEFAULT_THEME` 提供完整默认值；接入方只覆盖想要的键。`locales`
（`["en_us","zh_cn"]`）写进卡 `config`，否则 `i18n_content` 不落地。

## 4. 流式生命周期（CardKit API 序列）

```
cardkit_create → send_card_by_id → stream_element(answer) → update(面板全量)
                                                │
                     interaction.requested: 独立交互卡（回合卡保持流式）
                     interaction.resolved:  交互卡置终态 + 回合卡续流
                                                ▼
                          close_streaming(= 全量 update) → 关流式 + 页脚 + 面板收口
```

- 每次更新携带单调递增 `seq`；300317 由传输层自愈（`06-knowledge-freeze` Q1）。
- 会话龄 ≥540s 由引擎先重开会话（`02-engine` §4）。
- `settings` 与 `batch_update` 端点经真火实测不可用，一切走全量 `update`。

## 5. 交互卡 Schema

```ts
interface Interaction {
  id: string;
  kind: "clarify" | "approval" | "secret";
  title?: string;
  question: string;
  detail?: string;              // 审批：命令原文（等宽块呈现）
  options?: { id: string; label: string }[];
  multi_select?: boolean;
  free_text?: boolean;
  timeout_sec?: number;
}
```

状态机：`pending`（可交互）→ `confirmed` / `denied` / `expired` /
`unauthorized`（后四者零可交互控件）。

- 审批卡只给两个按钮：**允许一次 / 拒绝**（与各方 agent 的 fail-closed 语义一致；
  不提供「永久允许」——那会给用户一个看不见的长期授权）。
- 澄清卡的选项按钮回 `option:<序号>`，序号 → 原文由引擎按持有的 form 原值归一。
- `kind: "secret"` **不渲染**：引擎直接 fallback（口令不落卡）。
- 回调命名空间：`lsp_interaction`（新）/ `lsp_clarify_action`（v1 兼容）。

## 6. 字节预算

- 上限 **27000 bytes**（`CARD_BYTE_BUDGET`；官方硬限约 30KB，留外围裕度）。
- 超限裁剪顺序：**interim 行 → thinking 历史轮（保留当前轮）→ answer 尾部截断**
  （保留结尾并标「…(truncated)」）。
- 页脚与 answer 终值**永不裁剪**：终值超限交给 200860 确定性拒收 → 引擎降级红线。
- 裁剪打点：`TrimReport { trimmedInterim, trimmedThinkingRounds, answerTruncated, bytes }`。

## 7. markdown 卫生化

| 规则 | 原因 |
|------|------|
| 默认剥 `<at>` 标签 | 模型输出里的 `@所有人` 是安全事件；`allowAtUsers` 才放开 |
| 表格超量降级为代码块（保内容） | 表格撑爆字节预算 |
| 长文本按字符预算切分且围栏感知 | 流式可能停在未闭合代码围栏里 |
| 元素总数 ≤200，超出折叠尾部 | 飞书元素上限 |

## 8. 渲染层测试契约

`test/render.test.ts` 覆盖：初始卡（无面板 + 停止按钮）、流式卡（面板装配）、
定稿卡（关流式 + 页脚 + 无停止按钮）、裁剪三档顺序与预算回归、markdown 卫生化、
交互卡态、deliver 静态卡（空正文占位 + `job_id` 溯源）、元素上限折叠。

**任何渲染变更都必须补/改断言**；不接受「看起来对」的改动。
