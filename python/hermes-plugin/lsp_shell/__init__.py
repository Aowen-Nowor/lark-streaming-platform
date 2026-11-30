"""Hermes 薄壳 — 把 Hermes 这个 agent 接到本平台的 LSEP/2 事件流上。

定位（docs/design/05-runtimes.md §Hermes）：壳**不连飞书**，监听本机地址
（默认 ws://127.0.0.1:7811）供平台连接。它在 Hermes 插件系统里注册一个 `kind: platform`
的平台适配器，于是 Hermes 把壳当成「一个平台」：

- 平台 → 壳 → Hermes：`self.handle_message(MessageEvent)` 投递用户输入；
- Hermes → 壳 → 平台：适配器的 `send()` 把 agent 回复变成事件帧；
- 细粒度事件（token 增量 / 工具 / 审批 / 子代理 / 用量）走插件钩子
  （`on_stream_delta` / `post_tool_call` / `on_human_input_request` ...）。

两个**尚未在真机验证**的点（05-runtimes V1/V2）：
1. 平台插件的出站面是否足以承载流式：如果 Hermes 只给 `send()` 而没有增量/
   编辑能力，token 级流式只能靠 `on_stream_delta` 钩子（本文件已按此实现，
   `send()` 仅作终值兜底）。
2. Hermes 内置 Feishu 平台与本插件同名前，需在真机确认注册顺序与禁用方式。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from collections import OrderedDict
from contextlib import suppress
from typing import Any
from urllib.parse import urlsplit

logger = logging.getLogger("lsp.hermes_shell")

PLATFORM_NAME = "lsp_feishu"


def _timestamp() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _frame(event: str, chat_id: str, turn_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "v": 2,
        "event": event,
        "frame_id": f"sh_{int(time.time() * 1000)}_{event.replace('.', '_')}",
        "chat_id": chat_id,
        "turn_id": turn_id or "",
        "ts": int(time.time() * 1000),
        "payload": payload,
    }


class ShellBridge:
    """WS 服务端：收平台入站、发 LSEP/2 出站事件，持续接受平台重连。"""

    def __init__(self, url: str, on_inbound) -> None:
        self.url = url
        self.on_inbound = on_inbound
        self._ws = None
        self._task: asyncio.Task | None = None
        self._closed = False
        self._shutdown = asyncio.Event()
        self._turns: dict[str, str] = {}
        self._turn_n = 0
        self._aborted_chats: set[str] = set()
        self._pending_user_turns: set[str] = set()
        self._visible_turns: dict[str, str] = {}
        self._suppressed_turns: set[tuple[str, str]] = set()
        self._stream_id = uuid.uuid4().hex
        self._seq = 0
        self._seen_inbounds: OrderedDict[tuple[str, str], None] = OrderedDict()
        self._input_by_chat: dict[str, str] = {}
        self._pending: OrderedDict[int, dict[str, Any]] = OrderedDict()
        self._send_lock = asyncio.Lock()
        self._inbound_tasks: set[asyncio.Task] = set()

    def turn_for(self, chat_id: str) -> str:
        turn = self._turns.get(chat_id)
        if not turn:
            self._turn_n += 1
            turn = f"ht_{int(time.time() * 1000)}_{self._turn_n}"
            self._turns[chat_id] = turn
        return turn

    def active_turn_for(self, chat_id: str) -> str | None:
        """Return only a user-triggered turn that has actually become visible."""
        return self._visible_turns.get(chat_id)

    def close_turn(self, chat_id: str) -> None:
        turn_id = self._turns.pop(chat_id, None)
        self._visible_turns.pop(chat_id, None)
        if turn_id:
            self._suppressed_turns.discard((chat_id, turn_id))
        self._aborted_chats.discard(chat_id)

    async def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._closed = False
        self._shutdown.clear()
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        self._closed = True
        if self._task:
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        from .hooks import get_hooks
        get_hooks().unbind_bridge(self)
        for task in list(self._inbound_tasks):
            task.cancel()
        if self._inbound_tasks:
            await asyncio.gather(*self._inbound_tasks, return_exceptions=True)

    async def _run(self) -> None:
        import websockets  # 壳的依赖：websockets>=12,<16

        address = urlsplit(self.url)
        while not self._closed:
            try:
                async with websockets.serve(self._handle_connection, address.hostname, address.port or 80):
                    logger.info("shell listening on %s", self.url)
                    await self._shutdown.wait()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 — 壳必须自愈，不拖垮 Hermes
                logger.warning("shell listener failed (%s) — retry in 2s", exc)
                await asyncio.sleep(2.0)

    async def _handle_connection(self, ws) -> None:
        if self._ws is not None:
            old_ws = self._ws
            logger.warning("replacing previous platform connection")
            asyncio.create_task(old_ws.close(code=1000, reason="platform reconnected"))
        self._ws = ws
        from .adapter import LspPlatformAdapter
        from .hooks import get_hooks

        LspPlatformAdapter._active_bridge = self
        hooks = get_hooks()
        hooks.bind_loop(asyncio.get_running_loop())
        hooks.bind_bridge(self)
        logger.info("platform connected to shell — bridge and loop rebound")
        try:
            # Replay unacknowledged frames before accepting new events. The same
            # lock serializes replay with live emitters, preserving wire order.
            async with self._send_lock:
                for message in list(self._pending.values()):
                    await ws.send(json.dumps(message, ensure_ascii=False))
            async for raw in ws:
                if self._ws is not ws:
                    break
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if msg.get("type") == "ping":
                    await ws.send(json.dumps({"type": "pong", "id": msg.get("id")}))
                elif msg.get("type") == "ack" and msg.get("stream_id") == self._stream_id:
                    seq = msg.get("seq")
                    if isinstance(seq, int) and 0 < seq <= self._seq:
                        while self._pending and next(iter(self._pending)) <= seq:
                            self._pending.popitem(last=False)
                elif msg.get("type") in ("inbound", "interrupt"):
                    chat_id = str(msg.get("chat_id", ""))
                    if msg.get("type") == "inbound":
                        message_id = str(msg.get("message_id") or "")
                        key = (chat_id, message_id)
                        duplicate = bool(message_id) and key in self._seen_inbounds
                        if message_id:
                            self._seen_inbounds[key] = None
                            if len(self._seen_inbounds) > 10000:
                                self._seen_inbounds.popitem(last=False)
                        if not duplicate:
                            # A turn without an outstanding platform input was autonomous
                            # (for example Hermes background memory review). Retire its
                            # stale shell ID before arming the next user-triggered turn.
                            if chat_id in self._aborted_chats or chat_id not in self._visible_turns:
                                self.close_turn(chat_id)
                                self._pending_user_turns.add(chat_id)
                            self._input_by_chat[chat_id] = message_id
                            task = asyncio.create_task(self._dispatch_inbound(msg))
                            self._inbound_tasks.add(task)
                            task.add_done_callback(self._inbound_tasks.discard)
                        await ws.send(json.dumps({"type": "inbound_ack", "chat_id": chat_id, "message_id": message_id}))
                        await asyncio.sleep(0)
                        continue
                    task = asyncio.create_task(self._dispatch_inbound(msg))
                    self._inbound_tasks.add(task)
                    task.add_done_callback(self._inbound_tasks.discard)
                    await asyncio.sleep(0)
                elif msg.get("type") == "shutdown":
                    return
        except Exception as exc:  # noqa: BLE001 — 单次断线不影响监听
            logger.warning("shell link down (%s)", exc)
        finally:
            if self._ws is ws:
                self._ws = None
                if LspPlatformAdapter._active_bridge is self:
                    LspPlatformAdapter._active_bridge = None
            logger.warning("platform disconnected from shell — old connection cleared; pending=%d", len(self._pending))

    async def _dispatch_inbound(self, msg: dict[str, Any]) -> None:
        try:
            await self.on_inbound(msg)
        except Exception:
            logger.exception("shell inbound dispatch failed: chat_id=%s", msg.get("chat_id"))

    async def emit(self, event: dict[str, Any]) -> bool:
        chat_id = str(event.get("chat_id", ""))
        event_name = str(event.get("event", ""))
        turn_id = str(event.get("turn_id", ""))
        if chat_id and event_name != "deliver":
            visible_turn = self._visible_turns.get(chat_id)
            if visible_turn == turn_id and turn_id:
                # Once stopped, allow duplicate abort frames from Hermes stream-end
                # hooks while keeping all late review/final text out of the chat.
                if chat_id in self._aborted_chats and event_name != "turn.abort":
                    return False
            elif chat_id in self._pending_user_turns and turn_id:
                self._pending_user_turns.discard(chat_id)
                self._visible_turns[chat_id] = turn_id
            else:
                marker = (chat_id, turn_id)
                if marker not in self._suppressed_turns:
                    self._suppressed_turns.add(marker)
                    logger.info(
                        "suppressed Hermes event without platform input: chat_id=%s event=%s turn_id=%s",
                        chat_id,
                        event_name,
                        turn_id or "<missing>",
                    )
                return False

        async with self._send_lock:
            self._seq += 1
            message = {"type": "event", "stream_id": self._stream_id, "seq": self._seq, "event": event}
            message_id = self._input_by_chat.get(chat_id)
            if message_id:
                message["message_id"] = message_id
            self._pending[self._seq] = message
            # Bound memory during a prolonged outage; never hide an overflow.
            if len(self._pending) > 10000:
                self._pending.popitem(last=False)
                logger.error("SHELL REPLAY BUFFER OVERFLOW: oldest event lost; pending=10000")
            ws = self._ws
            if ws is None:
                logger.warning("shell event buffered while disconnected: event=%s seq=%d", event.get("event"), self._seq)
                return True
            try:
                await ws.send(json.dumps(message, ensure_ascii=False))
                return True
            except Exception:
                logger.warning("shell send failed — event retained for replay: seq=%d", self._seq, exc_info=True)
                # Detach immediately, so a replacement connection can bind even
                # if the old half-open handler hasn't observed its close yet.
                if self._ws is ws:
                    self._ws = None
                    from .adapter import LspPlatformAdapter
                    if LspPlatformAdapter._active_bridge is self:
                        LspPlatformAdapter._active_bridge = None
                asyncio.create_task(ws.close())
                return False

    # 便捷发射器 ---------------------------------------------------------

    async def abort(self, chat_id: str, reason: str = "user_stop", *, turn_id: str | None = None) -> bool:
        """Keep the turn ID for the stream-end duplicate; reset on the next inbound."""
        try:
            active_turn = self.active_turn_for(chat_id)
            if not active_turn:
                logger.warning("turn.abort skipped ts=%s chat_id=%s reason=%s no_active_turn", _timestamp(), chat_id, reason)
                return False
            if turn_id and turn_id != active_turn:
                logger.warning(
                    "turn.abort skipped ts=%s chat_id=%s requested_turn=%s active_turn=%s",
                    _timestamp(),
                    chat_id,
                    turn_id,
                    active_turn,
                )
                return False
            turn_id = turn_id or active_turn
            self._aborted_chats.add(chat_id)
            sent = await self.emit(_frame("turn.abort", chat_id, turn_id, {"reason": reason}))
            if sent:
                logger.info(
                    "bridge.abort sent ts=%s chat=%s turn_id=%s reason=%s",
                    _timestamp(),
                    chat_id,
                    turn_id,
                    reason,
                )
            else:
                logger.warning("bridge.abort send failed ts=%s chat_id=%s turn_id=%s", _timestamp(), chat_id, turn_id)
            return sent
        except Exception:
            logger.warning("turn.abort emit failed ts=%s chat_id=%s", _timestamp(), chat_id, exc_info=True)
            return False

    async def delta(self, chat_id: str, text: str) -> None:
        await self.emit(_frame("answer.delta", chat_id, self.turn_for(chat_id), {"delta": text}))

    async def snapshot(self, chat_id: str, text: str) -> None:
        await self.emit(_frame("answer.snapshot", chat_id, self.turn_for(chat_id), {"text": text}))

    async def final(self, chat_id: str, text: str, stats: dict[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {"text": text}
        if stats:
            payload["stats"] = stats
        await self.emit(_frame("answer.final", chat_id, self.turn_for(chat_id), payload))
        self.close_turn(chat_id)

    async def tool(self, chat_id: str, name: str, preview: str = "", duration_ms: float | None = None) -> None:
        turn = self.turn_for(chat_id)
        if duration_ms is None:
            await self.emit(_frame("tool.start", chat_id, turn, {"tool": name, "preview": preview[:200]}))
        else:
            await self.emit(
                _frame("tool.end", chat_id, turn, {"tool": name, "duration_ms": duration_ms, "output_preview": preview[:200]})
            )

    async def reasoning(self, chat_id: str, text: str) -> None:
        await self.emit(_frame("reasoning.delta", chat_id, self.turn_for(chat_id), {"text": text}))

    async def interaction(self, chat_id: str, interaction: dict[str, Any]) -> None:
        await self.emit(
            _frame("interaction.requested", chat_id, self.turn_for(chat_id), {"interaction": interaction})
        )

    async def notice(self, chat_id: str, text: str, level: str = "info") -> None:
        await self.emit(_frame("notice", chat_id, self.turn_for(chat_id), {"level": level, "text": text}))

    async def usage(self, chat_id: str, usage: dict[str, Any]) -> None:
        await self.emit(_frame("usage", chat_id, self.turn_for(chat_id), usage))

    async def deliver(self, chat_id: str, text: str, job_id: str = "") -> None:
        payload: dict[str, Any] = {"text": text}
        if job_id:
            payload["footer"] = {"job_id": job_id}
        await self.emit(_frame("deliver", chat_id, "", payload))


def _check_deps() -> bool:
    try:
        import websockets
    except ImportError:
        return False
    return True


def register(ctx) -> None:  # pragma: no cover - 需要 Hermes 真机
    """Hermes 插件入口（plugin.yaml: kind: platform）。

    接线三步（与 docs/design/05-runtimes.md §Hermes 一致）：
    1. 注册平台适配器 —— 收 `handle_message`、出 `send`；
    2. 注册流式/工具钩子 —— 把 token 增量与工具事件送进壳；
    3. 注册审批/提问钩子 —— 把 pending 项变成 `interaction.requested`。
    """
    from .adapter import LspPlatformAdapter, register_hooks

    ctx.register_platform(
        name=PLATFORM_NAME,
        label="Lark Streaming Platform",
        adapter_factory=LspPlatformAdapter,
        check_fn=_check_deps,
        max_message_length=4000,
        platform_hint=(
            "You are chatting through a Lark streaming-card platform. "
            "Answers are rendered progressively; keep tool output concise."
        ),
    )
    register_hooks(ctx)
