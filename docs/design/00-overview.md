# 00 · 总体设计 — 终态、范围与架构

> 本文件描述**当前交付物**。历史 Python 实现已冻结在 `legacy/python/`（只作对照
> oracle，不参与构建），不再是本项目的一部分。

## 1. 一句话

**飞书 / Lark 流式卡片平台**：用户在飞书发消息 → 平台把消息交给任意 agent
（Hermes / Codex / Claude / OpenClaw / dsh）→ agent 的流式输出实时渲染成飞书
卡片，用户在卡片上继续交互（审批、澄清、停止）。

## 2. 范围

**范围内**

- 飞书入站：长连接事件（单聊/群聊消息、@ 门控）+ 卡片回调 HTTP 端点
- 任意 agent 接入：一个 runtime 接口（7 个动词 + 能力声明），进程内或子进程
- 一个 chat 一个会话：`/agent` 切 agent、`/new` 重置、`/stop` 中断
- 卡片体验：打字机 / 面板（工具、推理、计划、文件、子代理）/ 页脚（模型、
  耗时、用量）/ 审批与澄清按钮 / 停止按钮 / 回合外静态卡（cron）
- 可靠性：卡片路径失败 → 原生文本兜底；seq 自愈；限频分道退避；看门狗

**范围外**

- 多租户与用户体系（单飞书应用凭证）
- 持久化（状态在内存；重启后卡片留在飞书，会话绑定丢失）
- agent 自身能力（工具执行、权限模型、模型选择）——由 agent 负责

## 3. 架构

```
飞书（长连接事件 / 卡片回调 HTTP）
   │
   ▼
FeishuEdge        src/feishu/edge.ts      归一化入站、去重、@门控、命令解析
   │                                       卡片回调验签 + 解密
   ▼
SessionRouter     src/session/router.ts   chat → runtime 绑定、平台命令
   │
   ▼
StreamingEngine   src/engine/             回合状态机、守卫、降级、GC
   │
   ▼
AgentRuntime      src/runtime/            codex / dsh / hermes / claude / openclaw
```

渲染与传输是引擎的下游依赖，不含任何 agent 概念：

```
src/render/     纯函数：RenderState + Theme → CardKit JSON（可快照测试）
src/transport/  CardKit / IM REST、seq 自愈、退避、字节预算、错误分类
```

**依赖红线**

1. `render` / `transport` 不 import `engine`、`session`、`runtime`、`feishu`。
2. `engine` 不出现任何 agent 名字；agent 差异只在 `runtime/*`。
3. `render` 是纯函数（无 IO、无时钟、无随机）。
4. runtime 只经 LSEP/2 事件说话，不直调渲染或传输。

## 4. 与历史实现的关系

| 项 | 处置 |
|----|------|
| Python `lark_streaming/` | 迁到 `legacy/python/`，冻结；CI 只跑它的历史测试且允许失败 |
| 双跑报告 / 适配层契约 / ADAPTER_SDK | 删除（内容已过时，被 `03-runtimes.md`、`04-session.md` 取代） |
| 知识冻结（CardKit 怪癖、事故档案） | 保留在 `06-knowledge-freeze.md`，逐条对应 TS 实现与测试 |

## 5. 关键决策（ADR）

| # | 决策 | 理由 | 日期 |
|---|------|------|------|
| D1 | 从头重设计，不在旧实现上打补丁 | 旧实现是宿主插件形态、出站单向 | 2026-11 |
| D3 | 仅 GitHub，MIT | — | 2026-11 |
| D7 | 可靠性第一：与飞书的交互不能出问题 > 功能 > 优雅 | 生产事故驱动的原则 | 2026-11 |
| D8 | 协议是永久契约，runtime 是可替换实现 | 第三方可只依文档接入 | 2026-11 |
| D10 | **版本号冻结 0.0.1**，只由用户明示变更 | 避免自动化版本漂移 | 2026-11-20 |
| **D11** | **核心语言 = TypeScript**（Node 22+）；Hermes 侧保留 Python 薄壳 | 飞书官方 Node SDK 提供长连接/事件分发/卡片回调；五个 agent 里三个在 Node 生态；类型化事件协议让校验分支编译期可查。Hermes 插件是进程内 Python，无法替代 | 2026-12 |
| **D12** | **平台拥有飞书双向**（入站 + 出站） | 终端体验要求「发消息 → agent → 卡片回复」全链路闭环；入站差异由 Edge 归一化吸收 | 2026-12 |
| **D13** | **runtime = 7 动词 + 能力声明** | 调研确认没有 agent 提供全集（dsh 走 SDK 无 token 增量、无中断），差异必须显式建模 | 2026-12 |
| **D14** | 卡片走 raw REST，不用 SDK 高层封装 | 300317/200850/200937 的处置需要完全掌控重试与 seq；SDK 只用于收事件 | 2026-12 |
| **D15** | Hermes 壳走「平台插件 + 钩子」，壳不连飞书 | Hermes 侧只能跑 Python；把壳当成 Hermes 的一个平台，细粒度事件用钩子 | 2026-12 |

## 6. 目录

```
src/protocol/   LSEP/2 类型与信封校验
src/transport/  CardKit/IM 客户端、错误分类、重试、seq 自愈、字节预算
src/render/     主题、markdown 卫生化、元素原语、三产物 + 裁剪、交互卡、静态卡
src/engine/     设置、状态机、守卫表、引擎
src/session/    chat ↔ runtime 路由与平台命令
src/feishu/     长连接 + 卡片回调（Edge）
src/runtime/    codex / dsh / hermes（claude、openclaw 见 03-runtimes）
src/cli.ts      常驻进程入口
test/           vitest：协议 / 传输 / 渲染 / 引擎
python/hermes-plugin/  Hermes 侧薄壳
legacy/python/  冻结的旧实现（对照 oracle）
```
