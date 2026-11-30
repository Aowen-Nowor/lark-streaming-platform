# fix18：回复引用、面板默认折叠与 Hermes 后台回合隔离

## 1. 首卡引用触发消息

根因在 runtime 出站帧：Feishu Edge 已保留收到的 `message_id`，但 Codex、dsh 和 Hermes 没把触发消息自身的 ID 放入 `turn.start.payload.reply_to`。引擎已有首卡回复分支，因此缺失锚点时只能按普通群消息发送。

Codex 和 dsh 现在在 `turn.start` 里传入入站消息的 `message_id`。Hermes 壳把当前入站 ID 随事件帧传回；Hermes runtime 只在待处理入站与事件匹配时，将该 ID 放进显式或自动补出的 `turn.start`。入站的 `reply_to`（用户引用的另一条消息）仍作为上下文，不作为卡片锚点。Edge 回归覆盖群聊 @ 消息和单聊，并断言触发 ID 与父消息 ID 不混淆。

引擎只在创建首卡时调用 `replyCardById`；后续流式内容和定稿仍更新同一张卡，不重复回复引用。没有触发消息 ID 时继续走 `sendCardByIdToChat`。`sendText` 使用群聊消息创建接口，没有回复接口，所以卡片路径失败后的原生文本兜底不带引用。

## 2. 面板默认折叠

`EngineSettings.panelDefaultExpanded` 默认值为 `false`。渲染函数接收该值，不读取环境变量；引擎将配置用于流式面板、预算裁剪计算和定稿渲染。CLI 通过 `LSP_PANEL_DEFAULT_EXPANDED=0|1` 覆盖，未设置时按 `0` 处理，README 也列出了该变量。

流式卡和定稿卡共用面板渲染函数，因此两者现在受同一配置控制。回归测试检查默认 `expanded === false`，并检查引擎设置为 `true` 时流式更新与定稿卡均展开。

## 3. Hermes 后台 memory review 不发群消息

此前 Python Shell 将所有 Hermes hook 事件和 `adapter.send()` 终值直接转发；没有平台入站触发的后台 review 因而能补开回合、建卡，并在卡片降级路径发出 “Nothing to save.”。

采用 Shell 侧按聊天跟踪的入站状态机：平台入站时登记一个待启动的用户回合；首个事件消费登记并标为当前可见回合。没有待处理入站或当前可见用户回合的事件会被 Shell 抑制，后台 review 的流式帧和最终文本都不会到达 TypeScript runtime。正常定稿会关闭可见回合；停止后仍接受重复 abort 帧，但不再放行同一回合的迟到文本。停止路由也只把已可见的用户回合视为活动回合。

这个信号取自 Shell 直接收到的平台入站和它维护的回合生命周期，能在事件进入 runtime 前拦截整条后台事件流，因此也不会触发 runtime 的原生文本降级。没有采用平台侧丢弃 `turn.start` 的备选：它位于转发链路更后面，不能像 Shell 过滤那样在源头阻断该后台回合后续的帧和兜底。Hermes 插件 hooks 不依赖消息文本匹配，memory review 功能本身未关闭，也未修改 Hermes 核心。

## 验证

- `npm run typecheck`：通过。
- `npm test`：通过，8 个测试文件、135 项测试。
- `./.venv/bin/pytest -q python/hermes-plugin/tests`：通过，24 项测试。新增状态机回归模拟正常用户回复、无入站的后台 review（无 Shell 事件外发）以及后续用户回合仍可停止。
- 版本保持 `0.0.1`；未 push。
