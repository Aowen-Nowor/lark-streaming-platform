import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HermesRuntime, type HermesRuntimeOptions } from "../src/runtime/hermes.js";
import { StreamingEngine } from "../src/engine/engine.js";
import type { FeishuTransport } from "../src/transport/client.js";
import type { InboundEnvelope, OutboundEnvelope } from "../src/protocol/types.js";
import { FakeTransport, frame } from "./helpers.js";

class Socket {
  static all: Socket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  private listeners = new Map<string, ((ev: { data?: unknown }) => void)[]>();
  constructor(_url: string) { Socket.all.push(this); }
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], fn]);
  }
  fire(type: string, ev = {}) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
  open() { this.readyState = 1; this.fire("open"); }
  close() { this.readyState = 3; this.fire("close"); }
  send(raw: string) { if (this.readyState !== 1) throw Error("closed"); this.sent.push(JSON.parse(raw)); }
  event(name: string, payload = {}, seq = 1) {
    this.fire("message", { data: JSON.stringify({ type: "event", stream_id: "shell-1", seq, event: frame(name, payload) }) });
  }
  static latest() { return this.all.at(-1)!; }
}
const input = { chat_id: "oc_test", message_id: "m1", text: "hello" } as InboundEnvelope;

let runtime: HermesRuntime;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
function make(emit: (ev: OutboundEnvelope) => Promise<void> = async () => {}, opts: Partial<HermesRuntimeOptions> = {}) {
  runtime = new HermesRuntime({ emit, log, now: () => Date.now(), newTurnId: () => "watchdog-turn" }, {
    url: "ws://test", reconnectDelayMs: 10, heartbeatIntervalMs: 100, heartbeatTimeoutMs: 30,
    firstEventTimeoutMs: 1000, ...opts,
  });
  return runtime;
}
async function open() { const pending = runtime.openSession(); Socket.latest().open(); await pending; }

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); Socket.all = []; vi.stubGlobal("WebSocket", Socket); });
afterEach(async () => { await runtime?.close(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Hermes link recovery", () => {
  it("close alone starts reconnect; stale callbacks cannot clear a new connection", async () => {
    make(); await open(); const old = Socket.latest(); old.close();
    await vi.advanceTimersByTimeAsync(10);
    expect(Socket.all).toHaveLength(2);
    Socket.latest().open(); await Promise.resolve(); old.fire("close");
    await runtime.send(input);
    expect(Socket.latest().sent.some((msg) => msg.type === "inbound")).toBe(true);
    expect(log.info).toHaveBeenCalledTimes(2);
  });

  it("failed reconnects back off and stop at maxReconnects", async () => {
    make(undefined, { maxReconnects: 2 }); await open(); Socket.latest().close();
    await vi.advanceTimersByTimeAsync(10); Socket.latest().close();
    await vi.advanceTimersByTimeAsync(20); Socket.latest().close();
    await vi.advanceTimersByTimeAsync(10000);
    expect(Socket.all).toHaveLength(3);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("reconnect exhausted"));
  });

  it("idle half-open link is detected; next inbound produces a complete card", async () => {
    const transport = new FakeTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, { settings: { clarifyWindowSec: 0 }, logger: log });
    make(async (ev) => { await engine.submit(ev); });
    try {
      await open(); await vi.advanceTimersByTimeAsync(140);
      expect(Socket.all).toHaveLength(2); Socket.latest().open(); await Promise.resolve();
      await runtime.send(input);
      Socket.latest().event("answer.final", { text: "空闲后正常回复" });
      await vi.advanceTimersByTimeAsync(1);
      expect(engine.presentation("oc_test", "t1").text).toBe("空闲后正常回复");
      expect(transport.counts.cardkitCloseStreaming).toBe(1);
    } finally { await engine.close(); }
  });

  it.each(["final", "abort"])("mid-turn reconnect replays %s once, preserving the card and zero queue_full", async (ending) => {
    const transport = new FakeTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, { settings: { clarifyWindowSec: 0 }, logger: log });
    const acks: string[] = [];
    make(async (ev) => { const ack = await engine.submit(ev); acks.push(ack.detail ?? ""); }, { heartbeatIntervalMs: 10000 });
    try {
      await open(); await runtime.send(input);
      Socket.latest().event("answer.delta", { delta: "前半" }, 1);
      await vi.advanceTimersByTimeAsync(1); Socket.latest().close();
      await vi.advanceTimersByTimeAsync(10); Socket.latest().open(); await Promise.resolve();
      Socket.latest().event("answer.delta", { delta: "前半" }, 1); // ACK lost before disconnect
      Socket.latest().event("answer.delta", { delta: "后半" }, 2);
      Socket.latest().event(ending === "final" ? "answer.final" : "turn.abort", ending === "final" ? { text: "前半后半" } : { reason: "user_stop" }, 3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(engine.presentation("oc_test", "t1").text).toBe("前半后半");
      expect(transport.counts.cardkitCreate).toBe(1);
      expect(transport.counts.cardkitCloseStreaming).toBe(1);
      if (ending === "abort") expect(JSON.stringify(transport.callsOf("cardkitCloseStreaming"))).toContain("**已停止**");
      expect(acks.some((ack) => ack.includes("queue_full"))).toBe(false);
      expect(Socket.latest().sent.filter((msg) => msg.type === "ack").map((msg) => msg.seq)).toEqual([1, 2, 3]);
    } finally { await engine.close(); }
  });

  it("inbound written into a half-open link is retried on reconnect and receives its card", async () => {
    const transport = new FakeTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, { settings: { clarifyWindowSec: 0 }, logger: log });
    make(async (ev) => { await engine.submit(ev); });
    try {
      await open(); await runtime.send(input); // Socket accepts the write, shell receives nothing.
      await vi.advanceTimersByTimeAsync(140);
      Socket.latest().open(); await Promise.resolve();
      expect(Socket.latest().sent.filter((msg) => msg.type === "inbound")).toEqual([expect.objectContaining({ message_id: "m1" })]);
      Socket.latest().event("answer.final", { text: "重连后收到输入" });
      await vi.advanceTimersByTimeAsync(1);
      expect(engine.presentation("oc_test", "t1").text).toBe("重连后收到输入");
    } finally { await engine.close(); }
  });

  it("pong keeps a healthy idle connection alive", async () => {
    make(); await open();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(100);
      const ping = Socket.latest().sent.at(-1)!;
      Socket.latest().fire("message", { data: JSON.stringify({ type: "pong", id: ping.id }) });
    }
    expect(Socket.all).toHaveLength(1);
  });

  it("missing first event forces reconnect, then shows a visible failure without resending inbound", async () => {
    const transport = new FakeTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, { settings: { clarifyWindowSec: 0 }, logger: log });
    make(async (ev) => { await engine.submit(ev); }, { heartbeatIntervalMs: 10000, firstEventTimeoutMs: 50 });
    try {
      await open(); await runtime.send(input);
      Socket.latest().fire("message", { data: JSON.stringify({ type: "inbound_ack", chat_id: input.chat_id, message_id: input.message_id }) });
      await vi.advanceTimersByTimeAsync(60);
      expect(Socket.all).toHaveLength(2); Socket.latest().open(); await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
      expect(Socket.all.flatMap((s) => s.sent).filter((msg) => msg.type === "inbound")).toHaveLength(1);
      expect(engine.presentation("oc_test", "watchdog-turn").text).toContain("本轮未收到回复");
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining("NO TURN EVENT"));
    } finally { await engine.close(); }
  });

  it("missing socket send logs an error, throws and starts recovery", async () => {
    make(); await open(); Socket.latest().close();
    expect(() => (runtime as unknown as { sendRaw(msg: object): void }).sendRaw({ type: "test" })).toThrow();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("send failed (test)"));
    await vi.advanceTimersByTimeAsync(10);
    expect(Socket.all).toHaveLength(2);
  });

  it("interrupt logs each platform step and carries the active turn id to Shell", async () => {
    make(); await open();
    Socket.latest().event("turn.start", {}, 1);
    await Promise.resolve();
    await Promise.resolve();

    await runtime.interrupt(input.chat_id);

    expect(Socket.latest().sent).toContainEqual({
      type: "interrupt", chat_id: input.chat_id, turn_id: "t1",
    });
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("interrupt ensure ok"));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("interrupt sendRaw ok"));
  });

  it("触发入站消息自己的 ID 成为首卡引用锚点，不使用该消息的 reply_to", async () => {
    const emitted: OutboundEnvelope[] = [];
    make(async (ev) => { emitted.push(ev); });
    await open();
    await runtime.send({ ...input, message_id: "om_trigger", reply_to: "om_parent" } as InboundEnvelope);
    Socket.latest().event("answer.delta", { delta: "reply" }, 1);
    await vi.advanceTimersByTimeAsync(1);

    const starts = emitted.filter((ev) => ev.event === "turn.start");
    expect(starts).toHaveLength(1);
    expect(starts[0]?.payload.reply_to).toBe("om_trigger");
    expect(starts[0]?.payload.reply_to).not.toBe("om_parent");
  });

  it("close cancels heartbeat, watchdog and reconnect timers", async () => {
    make(); await open(); await runtime.send(input); Socket.latest().close(); await runtime.close();
    await vi.advanceTimersByTimeAsync(10000);
    expect(Socket.all).toHaveLength(1);
  });
});
