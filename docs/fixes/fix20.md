# fix20 — 恢复 CI 的 npm 缓存

`package-lock.json` 已在 fix19 纳入版本管理，本次在 `.github/workflows/ci.yml` 的 `actions/setup-node@v4` 配置中恢复 `cache: npm`，Node 版本保持 `"22"`。依赖安装命令改为 `npm ci --no-audit --no-fund`，按 lockfile 安装依赖。

其余 CI 步骤保持原样，包括 `npm run typecheck`、`npm test` 和 `legacy-python` job。版本保持 `0.0.1`。

验收结果：

- 使用 `python3` 的 `yaml.safe_load` 解析 workflow，YAML 有效；同时校验 npm 缓存、安装命令及 `legacy-python` job 未变。
- `npm run typecheck` 通过，退出码 `0`。
- `npm test` 全通过：11/11 个测试文件，测试总数 179，通过数 179，失败数 0；退出码 `0`。

本次仅修改 `.github/workflows/ci.yml` 并新增本文档。
