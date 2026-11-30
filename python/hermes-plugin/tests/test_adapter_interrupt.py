"""Interrupt routing regressions; no Hermes gateway or running platform needed."""

from __future__ import annotations

import asyncio
import json
import logging
from unittest.mock import AsyncMock
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lsp_shell import ShellBridge
from lsp_shell.adapter import LspPlatformAdapter
from lsp_shell import hooks as hooks_module


def open_visible_turn(bridge: ShellBridge, chat_id: str) -> str:
    turn_id = bridge.turn_for(chat_id)
    bridge._visible_turns[chat_id] = turn_id
    return turn_id


class FakeAdapter(LspPlatformAdapter):
    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []
        self.received: list[object] = []
        self.fail_next = False
        self.bridge = ShellBridge("ws://127.0.0.1:7811", self._on_platform_inbound)
        self.bridge.emit = AsyncMock()

    def build_source(self, **fields):
        return fields

    async def handle_message(self, event) -> None:
        self.received.append(event)

    async def interrupt_session_activity(self, session_key: str, chat_id: str) -> None:
        self.calls.append((session_key, chat_id))
        if self.fail_next:
            self.fail_next = False
            raise RuntimeError("interrupt failed in adapter")


@pytest.fixture
def hooks(monkeypatch):
    instance = hooks_module.Hooks()
    monkeypatch.setattr(hooks_module, "_HOOKS", instance)
    return instance


@pytest.mark.parametrize("chat_id", ["oc_xxx", "lsp:oc_xxx"])
def test_interrupt_uses_remembered_session(hooks, chat_id):
    old_session = "agent:old:lsp_feishu:dm:lsp:oc_xxx"
    session_key = "agent:custom:lsp_feishu:dm:lsp:oc_xxx"
    hooks.remember(old_session, "oc_xxx")
    hooks.remember(session_key, "oc_xxx")
    hooks.remember("agent:main:lsp_feishu:dm:lsp:oc_other", "oc_other")
    adapter = FakeAdapter()
    active_turn = open_visible_turn(adapter.bridge, "oc_xxx")

    asyncio.run(adapter._on_platform_inbound({"type": "interrupt", "chat_id": chat_id}))

    assert adapter.calls == [(session_key, "oc_xxx")]
    event = adapter.bridge.emit.call_args.args[0]
    assert event["event"] == "turn.abort"
    assert event["chat_id"] == "oc_xxx"
    assert event["turn_id"] == active_turn
    assert event["payload"] == {"reason": "user_stop"}


@pytest.mark.parametrize("chat_id", ["oc_xxx", "lsp:oc_xxx"])
def test_interrupt_constructs_fallback_session(hooks, chat_id):
    hooks.remember("agent:main:lsp_feishu:dm:lsp:oc_other", "oc_other")
    adapter = FakeAdapter()
    active_turn = open_visible_turn(adapter.bridge, "oc_xxx")

    asyncio.run(adapter._on_platform_inbound({"type": "interrupt", "chat_id": chat_id}))

    assert adapter.calls == [("agent:main:lsp_feishu:dm:lsp:oc_xxx", "oc_xxx")]
    assert adapter.bridge.emit.call_args.args[0]["turn_id"] == active_turn


def test_idle_interrupt_logs_warning_and_does_not_emit_abort(hooks, caplog):
    hooks.remember("agent:custom:lsp_feishu:dm:lsp:oc_xxx", "oc_xxx")
    adapter = FakeAdapter()

    with caplog.at_level(logging.WARNING):
        asyncio.run(adapter._on_platform_inbound({"type": "interrupt", "chat_id": "oc_xxx"}))

    assert adapter.calls == [("agent:custom:lsp_feishu:dm:lsp:oc_xxx", "oc_xxx")]
    adapter.bridge.emit.assert_not_awaited()
    assert "interrupt target idle" in caplog.text
    assert "turn.abort sent" not in caplog.text


def test_interrupt_turn_mismatch_logs_warning_and_does_not_emit_abort(hooks, caplog):
    hooks.remember("agent:custom:lsp_feishu:dm:lsp:oc_xxx", "oc_xxx")
    adapter = FakeAdapter()
    active_turn = open_visible_turn(adapter.bridge, "oc_xxx")

    with caplog.at_level(logging.WARNING):
        asyncio.run(adapter._on_platform_inbound({
            "type": "interrupt", "chat_id": "oc_xxx", "turn_id": "stale-turn",
        }))

    assert adapter.calls == [("agent:custom:lsp_feishu:dm:lsp:oc_xxx", "oc_xxx")]
    adapter.bridge.emit.assert_not_awaited()
    assert f"requested=stale-turn active={active_turn}" in caplog.text


def test_unmapped_session_falls_back_to_most_recent_inbound_chat(hooks):
    hooks.remember("agent:known:lsp_feishu:dm:lsp:oc_known", "oc_known")
    hooks.remember("", "oc_latest")

    assert hooks.chat_of("20261129_164811_c60a8148") == "oc_latest"
    assert hooks.active_session_for("oc_latest") is None


def test_date_session_streams_delta_then_snapshot_after_inbound(hooks, monkeypatch, caplog):
    from types import ModuleType, SimpleNamespace

    gateway = ModuleType("gateway")
    gateway.__path__ = []
    platforms = ModuleType("gateway.platforms")
    platforms.__path__ = []
    event_module = ModuleType("gateway.platforms.event")

    class MessageEvent:
        def __init__(self, **fields):
            self.fields = fields

    event_module.MessageEvent = MessageEvent
    event_module.MessageType = SimpleNamespace(TEXT="text")
    monkeypatch.setitem(sys.modules, "gateway", gateway)
    monkeypatch.setitem(sys.modules, "gateway.platforms", platforms)
    monkeypatch.setitem(sys.modules, "gateway.platforms.event", event_module)
    monkeypatch.setattr(LspPlatformAdapter, "_active_bridge", None)

    adapter = FakeAdapter()
    hooks.bind_bridge(adapter.bridge)
    date_session = "20261129_164811_c60a8148"
    emitted = []
    adapter.bridge.emit = AsyncMock(side_effect=emitted.append)

    async def run():
        hooks.bind_loop(asyncio.get_running_loop())
        pending = []
        monkeypatch.setattr(hooks, "_fire", lambda coro: pending.append(asyncio.create_task(coro)))

        # The platform inbound has no Hermes session ID; its chat must still be remembered.
        await adapter._on_platform_inbound({"type": "inbound", "chat_id": "oc_xxx", "message_id": "m1", "text": "长文请求"})
        adapter.bridge._pending_user_turns.add("oc_xxx")
        assert len(adapter.received) == 1
        hooks.handler("on_stream_delta")(delta="首段", session_id=date_session)
        hooks.handler("on_stream_end")(final_text="首段完整答案", finished=True, session_id=date_session)
        await asyncio.gather(*pending)

    with caplog.at_level(logging.WARNING):
        asyncio.run(run())

    assert [event["event"] for event in emitted] == ["answer.delta", "answer.snapshot"]
    assert [event["payload"] for event in emitted] == [
        {"delta": "首段"},
        {"text": "首段完整答案"},
    ]
    assert all(event["chat_id"] == "oc_xxx" for event in emitted)
    assert emitted[0]["turn_id"] == emitted[1]["turn_id"]
    assert hooks.chat_of(date_session) == "oc_xxx"
    assert "on_stream_delta skipped" not in caplog.text
    assert "NO TURN EVENT" not in caplog.text


def test_skipped_stream_delta_logs_warning(hooks, monkeypatch, caplog):
    monkeypatch.setattr(LspPlatformAdapter, "_active_bridge", None)
    with caplog.at_level(logging.WARNING):
        hooks.handler("on_stream_delta")(delta="lost", session_id="unmapped-session")

    assert "hook=on_stream_delta skipped" in caplog.text


def test_interrupt_failure_keeps_shell_connection_processing(hooks, caplog):
    session_key = "agent:custom:lsp_feishu:dm:lsp:oc_xxx"
    hooks.remember(session_key, "oc_xxx")
    adapter = FakeAdapter()
    open_visible_turn(adapter.bridge, "oc_xxx")
    adapter.fail_next = True
    bridge = ShellBridge("ws://127.0.0.1:7811", adapter._on_platform_inbound)

    class FakeConnection:
        async def send(self, raw):
            pass

        async def __aiter__(self):
            for _ in range(2):
                yield json.dumps({"type": "interrupt", "chat_id": "oc_xxx"})

    with caplog.at_level(logging.WARNING):
        asyncio.run(bridge._handle_connection(FakeConnection()))

    assert adapter.calls == [(session_key, "oc_xxx"), (session_key, "oc_xxx")]
    assert "interrupt failed ts=" in caplog.text
    assert "chat_id=oc_xxx" in caplog.text
    assert "shell link down" not in caplog.text
    assert adapter.bridge.emit.call_count == 1


def test_interrupt_session_lookup_failure_is_logged(monkeypatch, caplog):
    def broken_hooks():
        raise RuntimeError("session lookup failed")

    monkeypatch.setattr(hooks_module, "get_hooks", broken_hooks)
    adapter = FakeAdapter()

    with caplog.at_level(logging.WARNING):
        asyncio.run(adapter._on_platform_inbound({"type": "interrupt", "chat_id": "oc_xxx"}))

    assert adapter.calls == []
    assert "session lookup failed" in caplog.text


def test_abort_emit_failure_is_logged_and_does_not_escape(hooks, caplog):
    adapter = FakeAdapter()
    open_visible_turn(adapter.bridge, "oc_xxx")
    adapter.bridge.emit.side_effect = RuntimeError("emit failed")
    with caplog.at_level(logging.WARNING):
        asyncio.run(adapter._on_platform_inbound({"type": "interrupt", "chat_id": "oc_xxx"}))
    assert "turn.abort emit failed" in caplog.text
    assert "interrupt failed:" not in caplog.text


@pytest.mark.parametrize("emit_fails", [False, True])
@pytest.mark.parametrize("interrupt_first", [False, True])
def test_unfinished_stream_emits_abort(hooks, monkeypatch, caplog, emit_fails, interrupt_first):
    adapter = FakeAdapter()
    open_visible_turn(adapter.bridge, "oc_xxx")
    monkeypatch.setattr(LspPlatformAdapter, "_active_bridge", adapter.bridge)
    hooks.remember("session", "oc_xxx")
    if emit_fails:
        adapter.bridge.emit.side_effect = RuntimeError("emit failed")

    async def run():
        hooks.bind_loop(asyncio.get_running_loop())
        # Await the scheduled coroutine deterministically, including its errors.
        pending = []
        monkeypatch.setattr(hooks, "_fire", lambda coro: pending.append(asyncio.create_task(coro)))
        if interrupt_first:
            await adapter._on_platform_inbound({"type": "interrupt", "chat_id": "oc_xxx"})
        hooks.handler("on_stream_end")(final_text="partial", finished=False, session_id="session")
        await asyncio.gather(*pending)

    with caplog.at_level(logging.WARNING):
        asyncio.run(run())
    events = [call.args[0] for call in adapter.bridge.emit.call_args_list]
    assert len(events) == (2 if interrupt_first else 1)
    assert all(event["event"] == "turn.abort" for event in events)
    assert len({event["turn_id"] for event in events}) == 1
    assert events[-1]["chat_id"] == "oc_xxx"
    assert events[-1]["payload"] == {"reason": "user_stop"}
    if emit_fails:
        assert "turn.abort emit failed" in caplog.text


def test_stream_end_logs_finished_and_session(hooks, monkeypatch, caplog):
    adapter = FakeAdapter()
    monkeypatch.setattr(LspPlatformAdapter, "_active_bridge", adapter.bridge)
    hooks.remember("session-42", "oc_xxx")

    async def run():
        hooks.bind_loop(asyncio.get_running_loop())
        pending = []
        monkeypatch.setattr(hooks, "_fire", lambda coro: pending.append(asyncio.create_task(coro)))
        hooks.handler("on_stream_end")(finished=True, final_text="done", session_id="session-42")
        await asyncio.gather(*pending)

    with caplog.at_level(logging.INFO):
        asyncio.run(run())
    assert "hook=on_stream_end" in caplog.text
    assert "finished=True" in caplog.text
    assert "session_id=session-42" in caplog.text


def test_next_inbound_after_abort_opens_a_new_turn(hooks):
    adapter = FakeAdapter()
    bridge = adapter.bridge

    class FakeConnection:
        async def send(self, raw):
            pass

        async def __aiter__(self):
            yield json.dumps({"type": "inbound", "chat_id": "oc_xxx"})

    async def run():
        old_turn = open_visible_turn(bridge, "oc_xxx")
        await bridge.abort("oc_xxx")
        received = []

        async def on_inbound(msg):
            received.append(bridge.turn_for(msg["chat_id"]))

        bridge.on_inbound = on_inbound
        await bridge._handle_connection(FakeConnection())
        assert len(received) == 1
        assert received[0] != old_turn

    asyncio.run(run())
