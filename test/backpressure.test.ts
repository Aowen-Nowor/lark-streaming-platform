import { describe, expect, it, vi } from "vitest";
import { HermesRuntime } from "../src/runtime/hermes.js";
import { StreamingEngine } from "../src/engine/engine.js";
import type { FeishuTransport } from "../src/transport/client.js";
import type { Ack, OutboundEnvelope } from "../src/protocol/types.js";
import { createSafeRuntimeEmit, FallbackTextAggregator } from "../src/runtime/fallback.js";
import { FakeTransport, frame } from "./helpers.js";

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const event = (name: string, payload = {}): OutboundEnvelope => frame(name, payload) as unknown as OutboundEnvelope;

class SlowTransport extends FakeTransport {
  override async cardkitStreamElement(cardId: string, elementId: string, content: string, seq = 0): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await super.cardkitStreamElement(cardId, elementId, content, seq);
  }
  override async cardkitUpdate(cardId: string, card: unknown, seq = 0): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await super.cardkitUpdate(cardId, card, seq);
  }
  override async cardkitCloseStreaming(cardId: string, card: unknown, seq = 0): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await super.cardkitCloseStreaming(cardId, card, seq);
  }
}

describe("slow card backpressure", () => {
  it.each(["final", "abort"])("800ms 链路下交错突发 200 answer + 76 reasoning → %s：全文、完整面板、零 queue_full / 原生消息", async (ending) => {
    vi.useFakeTimers();
    const transport = new SlowTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
      settings: { clarifyWindowSec: 0, pendingMax: 8 }, logger,
    });
    const fallback = new FallbackTextAggregator(transport, logger, 300,
      (chat, turn) => engine.presentation(chat, turn));
    const acks: Ack[] = [];
    const emit = createSafeRuntimeEmit({ runtimeName: "test", fallback, logger,
      submit: async (ev) => { const ack = await engine.submit(ev); acks.push(ack); return ack; } });
    try {
      await emit(event("turn.start"));
      const pending: Promise<void>[] = [];
      const answer = Array.from({ length: 200 }, (_, i) => String(i % 10)).join("");
      const reasoning = Array.from({ length: 76 }, (_, i) => `r${i},`).join("");
      let maxDepth = 0;
      for (let i = 0; i < 200; i++) {
        pending.push(emit(event("answer.delta", { delta: String(i % 10) })));
        if (i < 76) pending.push(emit(event("reasoning.delta", { text: `r${i},` })));
        // Continue receiving while the first API write is in flight.
        if (i % 20 === 19) await vi.advanceTimersByTimeAsync(200);
        const chats = engine.snapshotHealth(true).chats as Record<string, { queue_depth: number }>;
        maxDepth = Math.max(maxDepth, chats.oc_test!.queue_depth);
      }
      pending.push(emit(event("reasoning.end", { round: 1, duration_ms: 6800 })));
      if (ending === "abort") {
        pending.push(emit(event("turn.abort", { reason: "user_stop" })));
        pending.push(emit(event("turn.abort", { reason: "user_stop" })));
      } else {
        pending.push(emit(event("answer.final", { text: answer })));
        pending.push(emit(event("turn.ended")));
      }
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all(pending);
      await fallback.flushAll();
      expect(acks.filter((ack) => ack.detail?.includes("queue_full"))).toHaveLength(0);
      expect(acks.every((ack) => ack.verdict === "consumed")).toBe(true);
      expect(maxDepth).toBeLessThanOrEqual(2);
      const updates = (transport.counts.cardkitStreamElement ?? 0) + (transport.counts.cardkitUpdate ?? 0) +
        (transport.counts.cardkitCloseStreaming ?? 0);
      expect(updates).toBeLessThanOrEqual(20);
      expect(engine.presentation("oc_test", "t1")).toEqual({ text: answer, pending: false });
      const sealed = JSON.stringify(transport.callsOf("cardkitCloseStreaming").at(-1));
      expect(sealed).toContain(reasoning);
      expect(transport.counts.cardkitCloseStreaming).toBe(1);
      if (ending === "abort") expect(sealed).toContain("**已停止**");
      expect(transport.counts.sendText ?? 0).toBe(0);
    } finally {
      await engine.close();
      vi.useRealTimers();
    }
  });

  it("76 reasoning 帧独立突发合并成一次完整面板更新", async () => {
    vi.useFakeTimers();
    const transport = new SlowTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, { logger });
    try {
      await engine.submit(event("turn.start"));
      const pending = Array.from({ length: 76 }, (_, i) => engine.submit(event("reasoning.delta", { text: `r${i},` })));
      await vi.advanceTimersByTimeAsync(2000);
      expect((await Promise.all(pending)).every((ack) => ack.verdict === "consumed")).toBe(true);
      expect(transport.counts.cardkitUpdate).toBe(1);
      expect(JSON.stringify(transport.callsOf("cardkitUpdate"))).toContain(
        Array.from({ length: 76 }, (_, i) => `r${i},`).join(""));
      const close = engine.close();
      await vi.advanceTimersByTimeAsync(1000);
      await close;
    } finally {
      vi.useRealTimers();
    }
  });
});


describe("runtime and terminal delivery", () => {
  it("Hermes 建卡等待期间只补一个 turn.start，200 帧保持原顺序", async () => {
    vi.useFakeTimers();
    const transport = new SlowTransport();
    const create = transport.cardkitCreate.bind(transport);
    vi.spyOn(transport, "cardkitCreate").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return create();
    });
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
      settings: { clarifyWindowSec: 0, pendingMax: 8 }, logger,
    });
    const fallback = new FallbackTextAggregator(transport, logger, 300,
      (chat, turn) => engine.presentation(chat, turn));
    const submitted: OutboundEnvelope[] = [];
    const acks: Ack[] = [];
    const emit = createSafeRuntimeEmit({ runtimeName: "hermes", fallback, logger,
      submit: async (ev) => {
        submitted.push(ev);
        const ack = await engine.submit(ev);
        acks.push(ack);
        return ack;
      } });
    const runtime = new HermesRuntime({ emit, now: () => 0, newTurnId: () => "t1", log: logger }, { url: "ws://unused" });
    const receive = (ev: OutboundEnvelope) =>
      (runtime as unknown as { onMessage(raw: string): Promise<void> }).onMessage(JSON.stringify({ type: "event", event: ev }));
    try {
      const pending = Array.from({ length: 200 }, (_, i) => receive(event("answer.delta", { delta: `${i},` })));
      pending.push(receive(event("turn.ended")));
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all(pending);
      await fallback.flushAll();
      expect(submitted.filter((ev) => ev.event === "turn.start")).toHaveLength(1);
      expect(acks.every((ack) => ack.verdict === "consumed")).toBe(true);
      expect(engine.presentation("oc_test", "t1").text).toBe(
        Array.from({ length: 200 }, (_, i) => `${i},`).join(""));
      expect(transport.counts.sendText ?? 0).toBe(0);
    } finally {
      await engine.close();
      vi.useRealTimers();
    }
  });

  it("定稿窗口先返回 consumed、后台定稿失败时仍整条降级且不抛错", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.failOn("cardkitStreamElement", new Error("offline"));
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
      settings: { clarifyWindowSec: 0.1 }, logger,
    });
    const fallback = new FallbackTextAggregator(transport, logger, 300,
      (chat, turn) => engine.presentation(chat, turn));
    const emit = createSafeRuntimeEmit({ runtimeName: "test", fallback, logger, submit: (ev) => engine.submit(ev) });
    try {
      await emit(event("turn.start"));
      await emit(event("answer.final", { text: "完整答案" }));
      expect(transport.counts.sendText ?? 0).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(transport.callsOf("sendText")).toEqual([{ chatId: "oc_test", text: "完整答案" }]);
    } finally {
      await engine.close();
      vi.useRealTimers();
    }
  });
});
