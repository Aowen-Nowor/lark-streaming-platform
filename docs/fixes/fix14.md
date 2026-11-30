# fix14：平台 ↔ Shell 空闲断链恢复

仅修改本仓库中的平台 runtime 与 Python 插件，未部署、未提交。
上线时需同时使用本仓库新版平台和新版插件：心跳、入站确认和事件确认属于这对端点之间的桥接协议扩展。

## 行为

- `close` / `error` / 连接超时 / 发送失败会启动自动重连。
  默认退避 250ms、500ms、1s、2s、4s，最多连续失败 5 次；连接成功重置计数。
  旧连接的迟到 close/message 不影响新连接；主动关闭会清除所有定时器。
- 应用层 ping 默认每 5 秒发送，3 秒未收到匹配 pong 即判死并重连。
  Shell 的入站处理独立于 WS 读循环，模型忙碌不会阻止心跳与 ACK。
- Shell 每次连接都重新设置 `_active_bridge`、绑定事件循环；断开清除活动引用。
  钩子通过持久 ShellBridge 服务缓冲离线事件，不持有旧 WS。
- Shell 事件携带 `stream_id` / `seq`，平台确认并去重；Shell 重连时按顺序重放未确认帧。
  平台在接收阶段确认，继续使用 fix12 的并发提交与批处理，不串行等待每次卡片 I/O。
- 入站携带 `message_id` 并有 `inbound_ack`。平台重发未确认入站，Shell 去重，避免重复执行。
- 入站后默认 15 秒未收到该轮首个有效事件，记 error 并强制重连。
  再等 15 秒仍无事件，生成可见失败卡片：“与 Hermes 的连接异常，本轮未收到回复。请稍后重试。”
  首帧超时不等同于模型取消；后续真正回复仍可到达。
- 缓冲与去重状态在进程内，不能跨进程重启恢复。
  Shell 事件缓冲上限为 10000 帧；超过上限会记录显式 error 并移除最旧帧。

## 验证与真机验收

离线检查：`npm run typecheck`、`npm test`、`.venv/bin/python -m pytest python/hermes-plugin/tests -q`。
新增回归覆盖半开连接、断链自动重连、上限/退避、重复帧、断线后的最终回复与 abort、未确认入站重发/去重、首帧超时提示、Shell 重绑与离线钩子缓冲。

真实 loopback 集成脚本：`python python/hermes-plugin/tests/test_shell_bridge.py`（需要 websockets>=12,<16）。
当前执行沙箱禁止创建 socket，该脚本尚未在此环境跑通；pytest 中的内存连接直接运行实际 Shell 连接处理器，不需要网络权限。

真机验收建议：空闲超过 5 分钟后发新消息；长回合中主动断开 WS 后观察重连与完整定稿；停止回合确认显示“已停止”。
日志应出现平台 `shell connected` 与 Shell `platform connected to shell — bridge and loop rebound`，并持续正常收发心跳。
