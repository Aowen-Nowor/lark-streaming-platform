"""Standalone WS integration check: run with Hermes's venv Python.

    python python/hermes-plugin/tests/test_shell_bridge.py

Requires only the standard library and websockets>=12,<16. Uses an ephemeral
loopback port; no running Hermes gateway or platform is needed.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import socket
import sys


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lsp_shell import ShellBridge


TIMEOUT = 5.0


async def wait_until(predicate) -> None:
    async def poll() -> None:
        while not predicate():
            await asyncio.sleep(0.01)

    await asyncio.wait_for(poll(), TIMEOUT)


async def connect(url: str):
    import websockets

    # start() returns before the background listener has bound its socket.
    async def retry():
        while True:
            try:
                return await websockets.connect(url, open_timeout=1, close_timeout=1)
            except OSError:
                await asyncio.sleep(0.01)

    return await asyncio.wait_for(retry(), TIMEOUT)


async def receive_event(ws, name: str, chat_id: str) -> dict:
    message = json.loads(await asyncio.wait_for(ws.recv(), TIMEOUT))
    assert message["type"] == "event", message
    await ws.send(json.dumps({"type": "ack", "stream_id": message["stream_id"], "seq": message["seq"]}))
    event = message["event"]
    assert event["v"] == 2, event
    assert event["event"] == name, event
    assert event["chat_id"] == chat_id, event
    assert event["frame_id"], event
    assert isinstance(event["ts"], int), event
    assert event["turn_id"], event
    return event


async def round_trip(bridge: ShellBridge, ws, inbound: asyncio.Queue) -> None:
    messages = [
        {"type": "inbound", "chat_id": "chat-test", "text": "你好 Hermes"},
        {"type": "interrupt", "chat_id": "chat-test"},
    ]
    await ws.send("not valid JSON")
    for message in messages:
        await ws.send(json.dumps(message, ensure_ascii=False))
        received = await asyncio.wait_for(inbound.get(), TIMEOUT)
        assert received == message, received
        if message["type"] == "inbound":
            ack = json.loads(await asyncio.wait_for(ws.recv(), TIMEOUT))
            assert ack["type"] == "inbound_ack", ack

    await bridge.delta("chat-test", "你好")
    delta = await receive_event(ws, "answer.delta", "chat-test")
    assert delta["payload"] == {"delta": "你好"}, delta

    stats = {"input_tokens": 3, "output_tokens": 2}
    await bridge.final("chat-test", "你好！", stats)
    final = await receive_event(ws, "answer.final", "chat-test")
    assert final["payload"] == {"text": "你好！", "stats": stats}, final
    assert final["turn_id"] == delta["turn_id"], (delta, final)
    assert "chat-test" not in bridge._turns
    assert bridge.turn_for("chat-test") != final["turn_id"]
    # Hermes can start its memory review after the user response is complete.
    # No queued platform input means neither review frames nor its final text escape.
    sent_before_review = len(ws.sent)
    await bridge.delta("chat-test", "background thought")
    await bridge.final("chat-test", "Nothing to save.")
    assert len(ws.sent) == sent_before_review
    assert bridge.active_turn_for("chat-test") is None
    assert not bridge._pending

    # A subsequent platform input opens a visible turn that can still be stopped.
    stop_input = {"type": "inbound", "chat_id": "chat-test", "message_id": "om_stop", "text": "stop me"}
    await ws.send(json.dumps(stop_input))
    assert await asyncio.wait_for(inbound.get(), TIMEOUT) == stop_input
    stop_ack = json.loads(await asyncio.wait_for(ws.recv(), TIMEOUT))
    assert stop_ack["type"] == "inbound_ack"
    await bridge.delta("chat-test", "可停止")
    stop_delta = await receive_event(ws, "answer.delta", "chat-test")
    assert stop_delta["turn_id"] == bridge.active_turn_for("chat-test")
    assert await bridge.abort("chat-test", turn_id=stop_delta["turn_id"])
    stop_event = await receive_event(ws, "turn.abort", "chat-test")
    assert stop_event["turn_id"] == stop_delta["turn_id"]
    assert stop_event["payload"] == {"reason": "user_stop"}
    bridge.close_turn("chat-test")
    assert inbound.empty()
    await wait_until(lambda: not bridge._pending)


async def main() -> None:
    import websockets

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]

    inbound = asyncio.Queue()
    bridge = ShellBridge(f"ws://127.0.0.1:{port}", inbound.put)
    try:
        # A blocking start() would time out before any client connects.
        await asyncio.wait_for(bridge.start(), 0.5)
        listener = bridge._task
        assert listener is not None
        await bridge.start()
        assert bridge._task is listener

        async with await connect(bridge.url) as ws:
            await round_trip(bridge, ws, inbound)
        await wait_until(lambda: bridge._ws is None)
        assert not listener.done()

        # Normal disconnects leave the same listener accepting connections.
        async with await connect(bridge.url) as ws:
            await round_trip(bridge, ws, inbound)
            await ws.send(json.dumps({"type": "shutdown"}))
            await asyncio.wait_for(ws.wait_closed(), TIMEOUT)
            assert ws.close_code == 1000, ws.close_code
        await wait_until(lambda: bridge._ws is None)
        assert not bridge._closed
        assert not bridge._shutdown.is_set()
        assert bridge._task is listener and not listener.done()
        assert inbound.empty(), "shutdown must not be forwarded to on_inbound"

        # shutdown closes only its connection; reconnect without restarting.
        async with await connect(bridge.url) as ws:
            await round_trip(bridge, ws, inbound)
            assert bridge._task is listener
            await asyncio.wait_for(bridge.stop(), TIMEOUT)
            await asyncio.wait_for(ws.wait_closed(), TIMEOUT)
        assert listener.done()
        assert bridge._task is None
        assert bridge._ws is None
        assert bridge._closed

        # stop() must actually release the listening port.
        try:
            stopped_ws = await websockets.connect(
                bridge.url, open_timeout=1, close_timeout=1
            )
        except OSError:
            pass
        else:
            await stopped_ws.close()
            raise AssertionError("stop() left the listener accepting connections")

        # The same bridge can be started again on the same port.
        await asyncio.wait_for(bridge.start(), 0.5)
        assert bridge._task is not listener
        async with await connect(bridge.url) as ws:
            await round_trip(bridge, ws, inbound)
        await wait_until(lambda: bridge._ws is None)
    finally:
        await asyncio.wait_for(bridge.stop(), TIMEOUT)

    assert bridge._task is None
    assert bridge._ws is None


if __name__ == "__main__":
    asyncio.run(main())
    print("PASS")
