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
from contextlib import suppress
from typing import Any
from urllib.parse import urlsplit

logger = logging.getLogger("lsp.hermes_shell")

PLATFORM_NAME = "lsp_feishu"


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

    def turn_for(self, chat_id: str) -> str:
        turn = self._turns.get(chat_id)
        if not turn:
            self._turn_n += 1
            turn = f"ht_{int(time.time() * 1000)}_{self._turn_n}"
            self._turns[chat_id] = turn
        return turn

    def close_turn(self, chat_id: str) -> None:
        self._turns.pop(chat_id, None)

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
            await ws.close(code=1008, reason="platform already connected")
            return
        self._ws = ws
        logger.info("platform connected to shell")
        try:
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if msg.get("type") in ("inbound", "interrupt"):
                    await self.on_inbound(msg)
                elif msg.get("type") == "shutdown":
                    return
        except Exception as exc:  # noqa: BLE001 — 单次断线不影响监听
            logger.warning("shell link down (%s)", exc)
        finally:
            self._ws = None

    async def emit(self, event: dict[str, Any]) -> None:
        if self._ws is None:
            return
        try:
            await self._ws.send(json.dumps({"type": "event", "event": event}, ensure_ascii=False))
        except Exception:  # noqa: BLE001 — 链路抖动不阻塞 agent
            logger.debug("shell emit dropped")

    # 便捷发射器 ---------------------------------------------------------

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
