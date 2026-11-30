"""Exercise the actual Shell connection handler without requiring loopback sockets."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lsp_shell import ShellBridge
from lsp_shell.adapter import LspPlatformAdapter
from lsp_shell import hooks as hooks_module


class Connection:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.sent = []
        self.fail_send = False
        self.closed = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        raw = await self.incoming.get()
        if raw is None:
            raise StopAsyncIteration
        return json.dumps(raw)

    async def send(self, raw):
        if self.fail_send:
            raise ConnectionError("dead socket")
        self.sent.append(json.loads(raw))

    async def close(self, **kwargs):
        self.closed = True
        await self.incoming.put(None)

    async def push(self, message):
        await self.incoming.put(message)
        # Allow reader, inbound handler and hook run_coroutine_threadsafe to progress.
        for _ in range(8):
            await asyncio.sleep(0)


async def attach(bridge):
    ws = Connection()
    task = asyncio.create_task(bridge._handle_connection(ws))
    for _ in range(8):
        await asyncio.sleep(0)
    return ws, task


@pytest.fixture
def hooks(monkeypatch):
    hooks = hooks_module.Hooks()
    monkeypatch.setattr(hooks_module, "_HOOKS", hooks)
    monkeypatch.setattr(LspPlatformAdapter, "_active_bridge", None)
    return hooks


def test_mid_turn_disconnect_replays_hooks_and_final_and_rebinds_loop(hooks):
    async def run():
        inbound = asyncio.Queue()
        bridge = ShellBridge("ws://unused", inbound.put)
        ws, task = await attach(bridge)
        assert LspPlatformAdapter._active_bridge is bridge
        assert hooks._loop is asyncio.get_running_loop()
        hooks.remember("s", "chat")
        await ws.push({"type": "inbound", "chat_id": "chat", "message_id": "m1", "text": "hello"})
        assert ws.sent[0]["type"] == "inbound_ack"
        await bridge.delta("chat", "前半")
        first = ws.sent[-1]
        await ws.push({"type": "ack", "stream_id": first["stream_id"], "seq": first["seq"]})
        assert not bridge._pending
        await ws.close()
        await task
        assert LspPlatformAdapter._active_bridge is None
        # Hooks still target the durable buffer, never the dead WS connection.
        hooks.handler("on_stream_delta")(delta="后半", session_id="s")
        for _ in range(8):
            await asyncio.sleep(0)
        await bridge.final("chat", "前半后半")
        assert len(bridge._pending) == 2
        new, task = await attach(bridge)
        assert LspPlatformAdapter._active_bridge is bridge
        assert [m["event"]["event"] for m in new.sent] == ["answer.delta", "answer.final"]
        assert [m["event"]["payload"] for m in new.sent] == [{"delta": "后半"}, {"text": "前半后半"}]
        assert new.sent[0]["event"]["turn_id"] == first["event"]["turn_id"]
        assert new.sent[1]["event"]["turn_id"] == first["event"]["turn_id"]
        await new.push({"type": "ack", "stream_id": first["stream_id"], "seq": new.sent[-1]["seq"]})
        assert not bridge._pending
        await new.close()
        await task
        await bridge.stop()
        assert hooks._bridge() is None
    asyncio.run(run())


def test_lost_inbound_ack_deduplicates_reconnect_delivery(hooks):
    async def run():
        received = []
        async def inbound(msg):
            received.append(msg)
        bridge = ShellBridge("ws://unused", inbound)
        old, task = await attach(bridge)
        message = {"type": "inbound", "chat_id": "chat", "message_id": "m1", "text": "hello"}
        await old.push(message)
        assert old.sent[0]["type"] == "inbound_ack"
        await old.close()
        await task
        new, task = await attach(bridge)
        await new.push(message)
        assert received == [message]
        assert new.sent[0]["type"] == "inbound_ack"
        await bridge.final("chat", "answer")
        assert new.sent[-1]["message_id"] == "m1"
        await new.close()
        await task
    asyncio.run(run())


def test_background_review_after_user_reply_is_suppressed_but_user_turn_can_be_stopped(hooks):
    async def run():
        received = []
        bridge = ShellBridge("ws://unused", received.append)
        ws, task = await attach(bridge)

        user_input = {"type": "inbound", "chat_id": "chat", "message_id": "om_user", "text": "hello"}
        await ws.push(user_input)
        assert ws.sent[-1] == {"type": "inbound_ack", "chat_id": "chat", "message_id": "om_user"}
        await bridge.delta("chat", "visible answer")
        visible_delta = ws.sent[-1]["event"]
        assert visible_delta["event"] == "answer.delta"
        await bridge.final("chat", "visible answer")
        assert ws.sent[-1]["event"]["event"] == "answer.final"
        assert bridge.active_turn_for("chat") is None

        # Background memory review has no new inbound authorization. Its tool/
        # streaming output and native-text final must not cross the shell link.
        sent_before_review = len(ws.sent)
        await bridge.reasoning("chat", "review internal memory")
        await bridge.delta("chat", "Nothing to save.")
        await bridge.final("chat", "Nothing to save.")
        assert len(ws.sent) == sent_before_review
        assert bridge.active_turn_for("chat") is None

        stop_input = {"type": "inbound", "chat_id": "chat", "message_id": "om_stop", "text": "long task"}
        await ws.push(stop_input)
        assert ws.sent[-1]["message_id"] == "om_stop"
        await bridge.delta("chat", "working")
        active_turn = bridge.active_turn_for("chat")
        assert active_turn
        await bridge.abort("chat", turn_id=active_turn)
        stop_event = ws.sent[-1]["event"]
        assert stop_event["event"] == "turn.abort"
        assert stop_event["turn_id"] == active_turn

        await ws.close()
        await task
        await bridge.stop()

    asyncio.run(run())


def test_heartbeat_is_answered_while_inbound_handler_is_busy(hooks):
    async def run():
        release = asyncio.Event()
        async def inbound(msg):
            await release.wait()
        bridge = ShellBridge("ws://unused", inbound)
        ws, task = await attach(bridge)
        await ws.push({"type": "inbound", "chat_id": "chat", "message_id": "m1"})
        await ws.push({"type": "ping", "id": 42})
        assert {"type": "pong", "id": 42} in ws.sent
        await ws.close()
        await task
        assert bridge._inbound_tasks  # Disconnect must not cancel the running turn.
        release.set()
        await asyncio.gather(*bridge._inbound_tasks)
    asyncio.run(run())


def test_send_failure_retains_event_and_old_cleanup_does_not_detach_new_connection(hooks):
    async def run():
        bridge = ShellBridge("ws://unused", asyncio.Queue().put)
        old, old_task = await attach(bridge)
        await old.push({"type": "inbound", "chat_id": "chat", "message_id": "m1", "text": "hello"})
        old.fail_send = True
        await bridge.delta("chat", "保留")
        assert len(bridge._pending) == 1
        new, new_task = await attach(bridge)
        await old_task
        assert bridge._ws is new
        assert LspPlatformAdapter._active_bridge is bridge
        assert new.sent[0]["event"]["payload"] == {"delta": "保留"}
        await new.close()
        await new_task
    asyncio.run(run())


def test_unacknowledged_successful_write_is_replayed(hooks):
    async def run():
        bridge = ShellBridge("ws://unused", asyncio.Queue().put)
        old, task = await attach(bridge)
        await old.push({"type": "inbound", "chat_id": "chat", "message_id": "m1", "text": "hello"})
        await bridge.delta("chat", "ACK 前断开")
        original = old.sent[-1]
        await old.close()
        await task
        new, task = await attach(bridge)
        assert new.sent == [original]
        await new.close()
        await task
    asyncio.run(run())
