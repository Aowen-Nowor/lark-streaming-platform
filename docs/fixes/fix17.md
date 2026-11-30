# fix17：定稿关闭验证、重试与日志

## 范围与结论

以工作区已落地但未提交的 fix18 为基线，保留其全部改动。版本仍为 `0.0.1`，没有 push。

旧 `seal()` 的问题是：关闭全量更新的异常只记一条无异常详情的 warn，之后仍无条件 `finishSeal(..., false)` 并记录 `card sealed`；即使 PUT 返回 code 0，也没有进一步确认流式是否真的关闭。仅凭此前成功日志，无法判断飞书是否已应用定稿卡。

本次补齐请求与定稿阶段日志，增加关闭验证和一次重试。未更改定稿卡渲染结构，也未更改 Python 插件、停止路由或 runtime。`renderSealedCard(this.panelState(turn), this.theme, this.settings.panelDefaultExpanded)` 保持 fix18 的参数与行为。

## 传输日志

`src/transport/client.ts` 为每次实际 CardKit 更新 HTTP 尝试记录 info 日志，覆盖：

- `cardkit_update`、`cardkit_stream_element`、`cardkit_reopen_streaming`，以及新增的 `cardkit_verify_closed`。
- 请求操作名、截断至前 12 字符的 cardId、sequence。
- 成功响应的完整 JSON，包括 code/msg 和完整 data；失败记录业务码/消息或网络异常。自动重试的每次尝试都有自己的请求/结果日志。
- 复用 `sanitizeMessage` 脱敏；不记录请求正文、鉴权头、应用 secret 或 token。本地卡片大小预检失败也有 info 错误记录。

新增可注入的 `TransportOptions.logger`，默认使用 console，便于测试日志。

## 定稿步骤与关闭验证

`src/engine/engine.ts` 的 `seal()` 记录：

1. 定稿开始：chat、turn、cardId 前缀、reason、phase、pausePending。
2. 第一步 answer 终值的请求 seq、成功/失败；空正文明确记录 `skipped_empty`。
3. 第二步发送前，直接检查实际定稿卡 JSON，记录 `streaming`、`footer`（是否有 `footer_note`）、`stop`（是否有 `lsp_stop`）。不输出正文。现有渲染器在无有效页脚统计时可能只生成分隔线，日志按实际字段记录，不修改这一行为。
4. 第二步关闭请求的 seq、attempt、结果；验证请求的 seq、attempt、confirmed。

当前仓库传输层和已安装 SDK 的 CardKit card API 未提供已知可用的状态读回方法，因此没有猜测或新增 GET 端点。除了完整记录 PUT 响应，本次增加 `cardkitVerifyClosed`：在关闭请求之后，用递增 seq 对 answer 元素发送**相同的终值正文**进行探测。

- 只有现有 `CODE.STREAMING_CLOSED`（300309）能使验证返回 true。
- 返回 code 0 表示仍可流式写入，验证返回 false。
- sequence 冲突、streaming timeout、网络异常等其他错误全部表示未确认，不能假装成功。
- 探测不会调用 `callWithSeqRecovery`，也不会 reopen。探测不会因为 200850 把刚关闭的卡重开；传输层原有网络/瞬态重试仍保留。

关闭异常、探测 false 或探测异常，均会用当前计数器 `seq + 1` 重试一次全量关闭，并再验证一次。探测也占用递增 seq，所以正常序列示例为：answer=1 → close=2 → verify=3 → retry close=4 → verify=5。若第一次 close 本身失败，则直接 retry close=3。重试复用同一个定稿卡，不重推第一步、不重开流式、不创建新卡。

两次关闭尝试后仍未确认：

- 记录明确的 error：`seal FAILED ... close_unconfirmed after=2`，并发出 `internal_error` 生命周期事件。
- 保留 `sealFailed=true` 和新增的 `sealCloseFailed=true`。沿用终态清理，避免阻塞下一回合；内部 SEALED 阶段代表回合处理结束，不代表飞书关闭成功。
- **绝不记录 `card sealed` 成功日志**。该日志仅在验证 true 后出现，并附 `verified=streaming_closed`。
- 正文已经送达时，直接定稿帧返回 consumed，detail 为 `seal_close_unconfirmed`，避免触发原生正文重复投递。第一步终值失败仍走原有 fatal/fallback 路径。

验证能力的边界：300309 证明不能继续流式更新，不能读回或证明飞书网页/手机端的页脚、面板等全部像素状态。完整 PUT data 与发送前字段日志供实机排查。没有在单元测试中声称已定位或复现服务端间歇性丢失的根因；真实飞书最终显示仍需外部集成验证。

## 暂停窗口与中断核查

`SessionRouter.handleInbound(user.interrupt)` 只调用 runtime.interrupt，不取消 engine 的 pause timer，也不改 box/turn。fix18 下已空闲 runtime 可能不回发 abort，此时原暂停窗口到期仍会调用 seal 并完成验证。没有必要让定稿等待 runtime 中断完成：这会使无事件、慢响应的中断额外延迟定稿。

如果收到 `turn.abort`，引擎通过同一条 per-chat 串行链执行 seal，并取消 pause timer。关闭请求在途时收到 abort，也会排队到本轮完整关闭与验证之后，再由现有迟到 abort 守卫忽略，不会在两步之间重开卡片。

新增自动回归覆盖三种时序：

- `answer.final` 打开窗口 → 点击停止 → runtime 已空闲、不产生事件 → pause_expire 定稿并验证。
- 窗口内收到 abort → 立即定稿并验证 → 之后无重复定稿。
- pause_expire 的关闭 PUT 在途 → 收到 abort → 等验证结束后忽略迟到 abort，关闭与验证各一次。

这些回归均检查正文、页脚、停止按钮移除及不发生原生正文重复投递。非空/空正文路径均单独覆盖；未发现本地两步顺序或暂停窗口会取消关闭的证据。

## 验证结果

- `npm run typecheck`：通过。
- `npm test`：通过，9 个测试文件，155 项测试。新增 `test/seal.test.ts` 的 20 项回归；其余 135 项保持通过。
- 新增回归包括完整请求日志、API/网络错误、仅 300309 确认关闭、关闭无效后修复、连续未确认后明确 error 且无成功日志、第一步失败、暂停窗口三种中断时序，以及真实 FeishuTransport 配合假 HTTP 服务的 code 0 静默无操作端到端模拟。
- `./.venv/bin/pytest -q python/hermes-plugin/tests`：全部通过，24 项，没有排除测试。仅有现存 pytest-asyncio 配置弃用警告。本次未改插件代码。
- `git diff --check`：通过。
- `package.json` 版本保持 `0.0.1`；未执行 git commit 或 push。

详细过程、初始工作区状态、增量 diff、测试输出与首次回归测试修正记录见 `/tmp/codex-fix17.log`。
