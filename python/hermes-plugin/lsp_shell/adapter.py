"""Hermes 平台适配器 —— 壳的「平台侧」实现（BasePlatformAdapter 子类）。

它不连飞书：`send()` 把 Hermes 的回复送到本平台，入站由平台经 WS 推回来，
再用 `handle_message()` 交给 Hermes 的 agent loop。
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Any

from . import ShellBridge, _frame

logger = logging.getLogger("lsp.hermes_shell.adapter")

SHELL_URL = os.environ.get("LSP_PLATFORM_URL", "ws://127.0.0.1:7811")
CHAT_PREFIX = "lsp:"


def _split_chat(chat_id: str) -> str:
    """平台 chat_id → 发回平台的 chat_id（去掉平台加的命名空间前缀）。"""
    return chat_id[len(CHAT_PREFIX):] if chat_id.startswith(CHAT_PREFIX) else chat_id


class LspPlatformAdapter:  # pragma: no cover - 需要 Hermes 真机
    """最小可用的平台适配器。

    继承面（`BasePlatformAdapter`）在真机上按 Hermes 版本对齐；这里只实现
    平台生命周期需要的四个方法，其余由基类默认。导入是延迟的，因为
    `gateway.*` 只在 Hermes 进程内存在（插件发现期不加载）。
    """

    _active_bridge: Any | None = None

    def __init__(self, config: Any) -> None:
        from gateway.platforms.base import BasePlatformAdapter  # 延迟导入（Hermes 进程内）

        # 动态继承：避免在本仓库直接依赖 Hermes 内部模块
        self.__class__ = type(  # type: ignore[misc]
            "LspPlatformAdapterImpl", (LspPlatformAdapter, BasePlatformAdapter), {}
        )
        BasePlatformAdapter.__init__(self, config, __import__("gateway.config", fromlist=["Platform"]).Platform("lsp_feishu"))
        self.bridge = ShellBridge(SHELL_URL, self._on_platform_inbound)
        self._started = False

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        if not self._started:
            await self.bridge.start()
            self._started = True
        LspPlatformAdapter._active_bridge = self.bridge
        from .hooks import get_hooks

        get_hooks().bind_loop(asyncio.get_running_loop())
        self._mark_connected()
        return True

    async def disconnect(self) -> None:
        try:
            await self.bridge.stop()
        finally:
            self._started = False
            if LspPlatformAdapter._active_bridge is self.bridge:
                LspPlatformAdapter._active_bridge = None
            self._mark_disconnected()

    async def send(self, chat_id: str, content: str, reply_to: str | None = None, metadata: dict | None = None) -> Any:
        """Hermes → 平台：终值回复（流式细节由钩子承担）。"""
        from gateway.platforms.base import SendResult

        target = _split_chat(chat_id)
        finalize = bool((metadata or {}).get("finalize", True))
        if finalize:
            await self.bridge.final(target, content)
        else:
            await self.bridge.snapshot(target, content)
        return SendResult(success=True, message_id=f"lsp_{int(asyncio.get_event_loop().time() * 1000)}")

    async def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        return {"name": _split_chat(chat_id), "type": "dm"}

    # 平台 → Hermes ------------------------------------------------------

    async def _on_platform_inbound(self, msg: dict[str, Any]) -> None:
        chat_id = str(msg.get("chat_id", ""))
        if chat_id:
            from .hooks import get_hooks

            get_hooks().remember(str(msg.get("session_id") or ""), _split_chat(chat_id))
        if msg.get("type") == "interrupt":
            interrupt = getattr(self, "interrupt_session_activity", None)
            if callable(interrupt):
                await interrupt(_split_chat(chat_id))
            return
        from gateway.platforms.event import MessageEvent, MessageType

        source = self.build_source(
            chat_id=f"{CHAT_PREFIX}{chat_id}",
            chat_name=chat_id,
            chat_type="dm",
            user_id=str(msg.get("sender_id") or ""),
            user_name=str(msg.get("sender_id") or ""),
        )
        event = MessageEvent(
            text=str(msg.get("text") or ""),
            message_type=MessageType.TEXT,
            source=source,
            message_id=str(msg.get("message_id") or ""),
        )
        await self.handle_message(event)


def register_hooks(ctx) -> None:  # pragma: no cover - 需要 Hermes 真机
    """细粒度事件钩子：token 流 / 工具 / 推理 / 用量 / 审批 / 子代理。

    红线：钩子回调必须快速返回（Hermes 对热路径钩子有 30s 超时），而且
    回调异常只记日志，不打断 agent。
    """
    from .hooks import get_hooks

    hooks = get_hooks()
    for name in (
        "on_stream_delta",
        "on_stream_end",
        "post_tool_call",
        "on_human_input_request",
        "subagent_start",
        "subagent_stop",
        "post_api_request",
    ):
        ctx.register_hook(name, hooks.handler(name))
