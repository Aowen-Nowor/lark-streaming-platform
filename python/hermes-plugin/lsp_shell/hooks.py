"""Hermes 插件钩子 → LSEP/2 事件（token 流 / 工具 / 推理 / 用量 / 审批）。"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Callable

logger = logging.getLogger("lsp.hermes_shell.hooks")


class Hooks:
    """把 Hermes 的钩子回调翻译成壳事件。

    chat 映射：Hermes 的 session_id 不等于平台 chat_id；真机上由平台在入站时
    带上 chat_id，这里用 `session_id → chat_id` 的最近映射（一次性场景足够，
    多会话路由在 05-runtimes V3 里补齐）。
    """

    def __init__(self) -> None:
        self._chat_by_session: dict[str, str] = {}
        self._last_chat_id: str | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def remember(self, session_id: str, chat_id: str) -> None:
        if chat_id:
            self._last_chat_id = chat_id
        if session_id and chat_id:
            self._chat_by_session[session_id] = chat_id

    def chat_of(self, session_id: str) -> str | None:
        remembered = self._chat_by_session.get(session_id)
        if remembered:
            return remembered

        # Hermes may use keys such as agent:main:lsp_feishu:dm:lsp:<chat>.
        if ":lsp:" in session_id:
            _, chat_id = session_id.rsplit(":lsp:", 1)
            if chat_id:
                return chat_id
        return self._last_chat_id

    def _bridge(self) -> Any | None:
        from .adapter import LspPlatformAdapter

        # 由 adapter 实例在 connect 时注册；没有实例就静默跳过（CLI 场景）
        return getattr(LspPlatformAdapter, "_active_bridge", None)

    def _fire(self, coro) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            coro.close()
            return
        try:
            asyncio.run_coroutine_threadsafe(coro, loop)
        except Exception as exc:
            coro.close()
            logger.debug("hook coroutine scheduling failed: error=%s", type(exc).__name__)

    def handler(self, name: str) -> Callable[..., Any]:
        def on_stream_delta(delta: str = "", kind: str = "text", session_id: str = "", **_: Any) -> None:
            logger.debug("hook=%s session_id=%s delta_len=%d", "on_stream_delta", session_id, len(delta or ""))
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None:
                logger.debug(
                    "hook=on_stream_delta skipped: bridge_missing=%s chat_missing=%s session_id=%s",
                    bridge is None,
                    chat is None,
                    session_id,
                )
                return
            if not delta:
                return
            self._fire(bridge.delta(chat, delta) if kind == "text" else bridge.reasoning(chat, delta))

        def on_stream_end(final_text: str = "", finished: bool = True, session_id: str = "", **_: Any) -> None:
            logger.debug("hook=%s session_id=%s final_len=%d", "on_stream_end", session_id, len(final_text or ""))
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None or not finished:
                return
            # 终值由 adapter.send 承担（避免重复上卡），这里只补一次快照
            if final_text:
                self._fire(bridge.snapshot(chat, final_text))

        def post_tool_call(
            tool_name: str = "",
            duration_ms: int | float = 0,
            status: str = "success",
            session_id: str = "",
            **_: Any,
        ) -> None:
            logger.debug("hook=%s session_id=%s", "post_tool_call", session_id)
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None:
                return
            self._fire(bridge.tool(chat, tool_name, status, float(duration_ms)))

        def on_human_input_request(
            kind: str = "clarify",
            request_id: str = "",
            prompt: str = "",
            session_id: str = "",
            **_: Any,
        ) -> None:
            logger.debug("hook=%s session_id=%s", "on_human_input_request", session_id)
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None or not request_id:
                return
            mapped = "approval" if kind == "approval" else "secret" if kind == "sudo" else "clarify"
            self._fire(
                bridge.interaction(
                    chat,
                    {
                        "id": request_id,
                        "kind": mapped,
                        "question": prompt or "agent 需要你的确认",
                        "timeout_sec": 600,
                    },
                )
            )

        def subagent_start(subagent_id: str = "", role: str = "", goal: str = "", session_id: str = "", **_: Any) -> None:
            logger.debug("hook=%s session_id=%s", "subagent_start", session_id)
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None:
                return
            self._fire(
                bridge.emit(
                    {
                        "v": 2,
                        "event": "subagent.started",
                        "frame_id": f"sub_{subagent_id}",
                        "chat_id": chat,
                        "turn_id": bridge.turn_for(chat),
                        "payload": {"id": subagent_id, "role": role, "goal": goal, "status": "running"},
                    }
                )
            )

        def subagent_stop(
            subagent_id: str = "", child_status: str = "done", child_summary: str = "", session_id: str = "", **_: Any
        ) -> None:
            logger.debug("hook=%s session_id=%s", "subagent_stop", session_id)
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None:
                return
            self._fire(
                bridge.emit(
                    {
                        "v": 2,
                        "event": "subagent.finished",
                        "frame_id": f"sub_{subagent_id}_end",
                        "chat_id": chat,
                        "turn_id": bridge.turn_for(chat),
                        "payload": {"id": subagent_id, "status": child_status, "summary": child_summary},
                    }
                )
            )

        def post_api_request(usage: dict | None = None, session_id: str = "", **_: Any) -> None:
            logger.debug("hook=%s session_id=%s", "post_api_request", session_id)
            bridge, chat = self._bridge(), self.chat_of(session_id)
            if bridge is None or chat is None or not isinstance(usage, dict):
                return
            self._fire(
                bridge.usage(
                    chat,
                    {
                        "input_tokens": int(usage.get("input_tokens") or 0),
                        "output_tokens": int(usage.get("output_tokens") or 0),
                        "reasoning_tokens": usage.get("reasoning_tokens"),
                    },
                )
            )

        callback = {
            "on_stream_delta": on_stream_delta,
            "on_stream_end": on_stream_end,
            "post_tool_call": post_tool_call,
            "on_human_input_request": on_human_input_request,
            "subagent_start": subagent_start,
            "subagent_stop": subagent_stop,
            "post_api_request": post_api_request,
        }[name]

        def safe_callback(*args: Any, **kwargs: Any) -> Any:
            try:
                return callback(*args, **kwargs)
            except Exception as exc:
                logger.debug("hook callback failed: hook=%s error=%s", name, type(exc).__name__)
                return None

        return safe_callback


def make_hooks() -> Hooks:
    return Hooks()


_HOOKS: Hooks | None = None


def get_hooks() -> Hooks:
    """Return the shared hook instance used by registration and the adapter."""
    global _HOOKS
    if _HOOKS is None:
        _HOOKS = make_hooks()
    return _HOOKS
