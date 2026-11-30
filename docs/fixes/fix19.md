# fix19 — issue #17：CLI / JSON-RPC 测试与 lockfile

为 `spawnJsonRpc` 新增假子进程覆盖，验证 result/error 往返、请求超时和迟到响应、启动失败与退出时清理在途请求、服务端请求处理和 fail-closed、通知、stdout 脏行，以及关闭时的 SIGTERM→SIGKILL 升级与重复调用。测试通过模拟子进程事件流执行，避免测试依赖沙箱的进程启动权限。

在 `src/cli.ts` 导出并测试 runtime 选择及告警、面板展开值解析、凭证对应的退出码、stop control 的中断分发与成功/失败日志。入口仅在作为 CLI 直接执行时启动 `main()`；运行时装配和控制处理行为保持原样。

仓库原有本地 `package-lock.json` 与 `package.json` 的 name、version、dependencies、devDependencies、engines 一致，直接保留并纳入本次改动，未重新生成。`npm_config_ignore_scripts=true npm ci --dry-run` 校验通过。README 没有无 lockfile 的说明，无需调整。

验收结果：`npm run typecheck` 通过；`npm test` 全通过，11 个测试文件、179/179 用例。
