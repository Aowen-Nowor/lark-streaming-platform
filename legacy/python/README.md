# Python 旧实现（冻结）

这是 0.0.1 的 Python 实现，**已不是交付物**，保留只为一件事：作为行为对照的
oracle（渲染产物、回合语义、错误分类的参考实现）。

- 不参与构建，不被 TypeScript 代码 import；
- CI 会跑它自己的历史测试，但**允许失败**（`continue-on-error`），不阻断主流水线；
- 不再接受新功能；发现缺陷时，修 TypeScript 侧，不动这里。

当前实现的对应位置见 `docs/design/00-overview.md` §6。

运行时（仅本地排查用）：

```bash
cd legacy/python
pip install -e ".[gateway,dev]"
python -m pytest -q
```
