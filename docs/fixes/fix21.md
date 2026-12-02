# fix21 — 冒烟脚本走引擎验证过的定稿路径

原脚本直接调用传输层关闭流式，没有经过 `StreamingEngine.seal()`，无法验证 fix17 的关闭探测和未确认重试。本次将主卡流程改为公开的 LSEP/2 入口：`turn.start` 建回合并建卡发表，逐帧提交三次 `answer.delta`，批量提交工具、思考、计划及 `usage` 事件触发面板全量更新，最后提交 `answer.final`。

冒烟引擎配置 `clarifyWindowSec: 0`，使 `answer.final` 等待内部 `seal()` 完成：写入正文终值、提交关闭流式的定稿卡、使用同一正文探测 300309；未确认时由原有引擎逻辑重试一次。脚本逐项检查 Ack，`fallback`、`degraded` 或 `consumed` 携带 `seal_close_unconfirmed` 均记录 FAIL，最终以非零状态退出，不再把关闭请求被接受当作定稿成功。

保留三帧打字机、工具/思考/计划面板、定稿页脚（耗时、模型、token 用量）、原生文本兜底测试、可选 `FEISHU_ANCHOR_MESSAGE_ID` 回复锚点检查、逐项 PASS/FAIL 和调用计数汇总。主卡序号与节流由引擎维护；可选锚点仍直接验证回复接口，避免引擎对失效锚点的自动直发掩盖失败。引擎在 `finally` 中关闭并清理计时器。CLI 继续要求显式设置 `FEISHU_E2E_REAL=1`；模块导入不执行真机冒烟。

新增 `test/smoke.test.ts`，使用真实 `StreamingEngine`、真实 `FeishuTransport` 和模拟 HTTP 响应，覆盖 9 项：正常 300309 确认、首次关闭未生效后重试成功、持续开流、探测报错、关闭报错、正文终值写入失败、建卡失败、回复锚点成功及失败。同时检查连续递增序号、三帧各自写出、面板全量更新、定稿页脚、同一定稿卡重试和原生文本发送。

验收结果：

- `npm run typecheck` 通过，退出码 `0`。
- `npm test` 全通过：12/12 个测试文件，测试总数 **188**，通过数 **188**，失败数 **0**；退出码 `0`（原有 179 项 + 新增 9 项）。
- 沙箱中 `npm run smoke` 的 `tsx` 启动器创建 IPC 管道时被拒绝（`EPERM`），尚未进入脚本；改用 `FEISHU_E2E_REAL=0 node --import tsx scripts/smoke-feishu.ts` 检查，同一脚本按预期拒绝执行并退出 `2`，未发送真实卡片。
- 真飞书冒烟未执行，留待真实凭证环境验收。

本次仅修改 `scripts/smoke-feishu.ts`，新增 `test/smoke.test.ts` 和本文档；engine、render、transport 行为未修改，版本保持 `0.0.1`。
