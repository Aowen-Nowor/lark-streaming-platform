import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamingEngine } from "../src/engine/engine.js";
import type { FeishuTransport } from "../src/transport/client.js";
import { CODE, FeishuError } from "../src/transport/errors.js";
import { FakeTransport, frame } from "./helpers.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
function setup(window = 0) {
  const transport = new FakeTransport();
  const clock = { t: 1000 };
  const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
    clock: () => clock.t, logger,
    settings: { clarifyWindowSec: window, panelFlushSec: 0, gcSweepSec: 300 },
  });
  return { transport, engine, clock };
}
const interaction = { id: "q1", kind: "clarify", question: "Which?", options: [{ id: "a", label: "A" }] };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("R2 reply-anchor boundary (Q10)", () => {
  it.each([CODE.MSG_NOT_FOUND, CODE.REPLY_ANCHOR_INVALID, CODE.MSG_RECALLED, CODE.MSG_DELETED])(
    "only definitive failure %s permits one direct send of the same card", async (code) => {
      const { engine, transport } = setup();
      const reply = vi.spyOn(transport, "replyCardById").mockRejectedValue(new FeishuError("dead anchor", code));
      try {
        expect((await engine.submit(frame("turn.start", { reply_to: "om_anchor" }))).verdict).toBe("consumed");
        expect(reply).toHaveBeenCalledTimes(1);
        expect(reply).toHaveBeenCalledWith("om_anchor", "card_1");
        expect(transport.callsOf("sendCardByIdToChat")).toEqual([{ chatId: "oc_test", cardId: "card_1" }]);
        await engine.submit(frame("answer.final", { text: "done" }));
        expect(transport.counts.cardkitCreate).toBe(1);
        expect(transport.counts.sendCardByIdToChat).toBe(1);
        expect(transport.counts.sendText ?? 0).toBe(0);
      } finally { await engine.close(); }
    },
  );

  it.each([new TypeError("delivery unknown"), new FeishuError("unknown", 500), new FeishuError("throttled", CODE.RATE_LIMIT)])(
    "unknown or retryable reply result cannot switch delivery channels: %s", async (error) => {
      const { engine, transport } = setup();
      vi.spyOn(transport, "replyCardById").mockRejectedValue(error);
      try {
        expect(await engine.submit(frame("turn.start", { reply_to: "om_anchor" }))).toMatchObject({ verdict: "fallback", detail: expect.stringContaining("send_failed:") });
        expect(transport.counts.sendCardByIdToChat ?? 0).toBe(0);
        const writes = transport.calls.length;
        expect((await engine.submit(frame("answer.delta", { delta: "late" }))).verdict).toBe("degraded");
        expect(transport.calls).toHaveLength(writes);
        expect(engine.snapshotHealth().degraded_chats).toBe(1);
      } finally { await engine.close(); }
    },
  );
});

describe("Tier A clarify/stop engine boundary", () => {
  it("final window admits clarify, cancels the timer, buffers with zero API, resumes once", async () => {
    vi.useFakeTimers();
    const { engine, transport } = setup(1);
    try {
      await engine.submit(frame("turn.start"));
      expect(await engine.submit(frame("answer.final", { text: "before" }))).toMatchObject({ verdict: "consumed", detail: "seal_window_open" });
      expect(transport.counts.cardkitCloseStreaming ?? 0).toBe(0);
      await engine.submit(frame("interaction.requested", { interaction }));
      const writes = transport.calls.length;
      expect(engine.resolveInteraction("q1")).not.toBeNull();
      for (const [name, payload] of [
        ["answer.delta", { delta: " discarded" }],
        ["answer.snapshot", { text: "buffer" }],
        ["answer.delta", { delta: " + tail" }],
        ["tool.start", { tool: "terminal", preview: "buffered tool" }],
      ] as const) {
        const pending = engine.submit(frame(name, payload));
        await vi.advanceTimersByTimeAsync(800);
        expect((await pending).verdict).toBe("consumed");
      }
      await vi.advanceTimersByTimeAsync(1100);
      expect(transport.calls).toHaveLength(writes);
      expect(engine.presentation("oc_test", "t1").text).toBe("");
      await engine.submit(frame("interaction.resolved", { request_id: "q1", choice: "option:0" }));
      expect(engine.presentation("oc_test", "t1")).toEqual({ text: "buffer + tail", pending: true });
      expect(JSON.stringify(transport.callsOf("cardkitUpdate"))).toContain("buffered tool");
      expect(engine.resolveInteraction("q1")).toBeNull();
      const resumedWrites = transport.calls.length;
      await engine.submit(frame("interaction.resolved", { request_id: "q1", choice: "option:0" }));
      expect(transport.calls).toHaveLength(resumedWrites);
      await engine.submit(frame("turn.abort", { reason: "user_stop" }));
      const sealed = JSON.stringify(transport.callsOf("cardkitCloseStreaming").at(-1));
      expect(sealed).toContain("buffer + tail");
      expect(sealed).toContain("**Stopped**");
      expect(sealed).not.toContain('"tag":"button"');
      expect(engine.presentation("oc_test", "t1").pending).toBe(false);
    } finally { await engine.close(); }
  });

  it("final during PAUSED seals buffered text and panels without requiring a response", async () => {
    const { engine, transport } = setup();
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("interaction.requested", { interaction }));
      const writes = transport.calls.length;
      await engine.submit(frame("answer.delta", { delta: "paused answer" }));
      await engine.submit(frame("tool.start", { tool: "terminal", preview: "paused panel" }));
      expect(transport.calls).toHaveLength(writes);
      expect((await engine.submit(frame("answer.final"))).verdict).toBe("consumed");
      expect(engine.presentation("oc_test", "t1")).toEqual({ text: "paused answer", pending: false });
      expect(JSON.stringify(transport.callsOf("cardkitCloseStreaming"))).toContain("paused panel");
      expect(engine.resolveInteraction("q1")).toBeNull();
      const sealedWrites = transport.calls.length;
      expect((await engine.submit(frame("interaction.requested", { interaction }))).verdict).toBe("fallback");
      expect(transport.calls).toHaveLength(sealedWrites);
    } finally { await engine.close(); }
  });
});

describe("turn.ended engine boundary", () => {
  it("seals immediately even when the clarify window is enabled, then ignores duplicate end frames", async () => {
    const { engine, transport } = setup(1);
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("answer.delta", { delta: "partial" }));
      const ended = await engine.submit(frame("turn.ended", { text: "final result", model: "offline-fixture" }));
      expect(ended).toMatchObject({ verdict: "consumed" });
      expect(engine.presentation("oc_test", "t1")).toEqual({ text: "final result", pending: false });
      expect(transport.callsOf("cardkitCloseStreaming")).toHaveLength(1);
      expect(JSON.stringify(transport.callsOf("cardkitCloseStreaming")[0])).toContain("final result");
      expect(JSON.stringify(transport.callsOf("cardkitCloseStreaming")[0])).toContain("offline-fixture");

      expect((await engine.submit(frame("turn.ended", { text: "duplicate" }))).verdict).toBe("consumed");
      expect(transport.callsOf("cardkitCloseStreaming")).toHaveLength(1);
    } finally { await engine.close(); }
  });
});

describe("02-engine queue and degradation boundaries", () => {
  it("CREATING queues same-chat answer/panel, while another chat can create immediately", async () => {
    const { engine, transport } = setup();
    let release!: (card: string) => void;
    const original = transport.cardkitCreate.bind(transport);
    const create = vi.spyOn(transport, "cardkitCreate").mockImplementationOnce(() => new Promise((resolve) => { release = resolve; })).mockImplementation(original);
    try {
      const start = engine.submit(frame("turn.start"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      const pending = [
        engine.submit(frame("answer.delta", { delta: "queued" })),
        engine.submit(frame("tool.start", { tool: "terminal" })),
        engine.submit(frame("answer.final", { text: "queued final" })),
      ];
      expect((await engine.submit(frame("turn.start", {}, { chat: "other" }))).verdict).toBe("consumed");
      expect(transport.counts.cardkitStreamElement ?? 0).toBe(0);
      release("pending-card");
      expect((await Promise.all([start, ...pending])).every((ack) => ack.verdict === "consumed")).toBe(true);
      expect(create).toHaveBeenCalledTimes(2);
      expect(engine.presentation("oc_test", "t1")).toEqual({ text: "queued final", pending: false });
      expect(transport.callsOf("cardkitCloseStreaming")[0]).toMatchObject({ cardId: "pending-card" });
    } finally { release?.("pending-card"); await engine.close(); }
  });

  it.each([[CODE.RATE_LIMIT, 60], [CODE.CARD_SIZE, 30]])("cooldown %s forbids API until exact %ss boundary; next frame recovers", async (code, seconds) => {
    const { engine, transport, clock } = setup();
    transport.failOnce("cardkitCreate", new FeishuError("failed", code));
    try {
      expect((await engine.submit(frame("turn.start"))).verdict).toBe("fallback");
      clock.t += seconds! - 0.001;
      expect((await engine.submit(frame("turn.start", {}, { turn: "next" }))).verdict).toBe("degraded");
      expect(transport.counts.cardkitCreate).toBe(1);
      clock.t += 0.001;
      expect((await engine.submit(frame("turn.start", {}, { turn: "next" }))).verdict).toBe("consumed");
      expect(transport.counts.cardkitCreate).toBe(2);
      expect(engine.snapshotHealth().degraded_chats).toBe(0);
    } finally { await engine.close(); }
  });
});
