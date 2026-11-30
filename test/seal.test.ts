import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamingEngine } from "../src/engine/engine.js";
import { FeishuTransport } from "../src/transport/client.js";
import { CODE, FeishuError } from "../src/transport/errors.js";
import { SessionRouter } from "../src/session/router.js";
import type { AgentRuntime } from "../src/runtime/types.js";
import { FakeTransport, frame } from "./helpers.js";

function setup(window = 0) {
  const transport = new FakeTransport();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const lifecycle = vi.fn();
  const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
    settings: { clarifyWindowSec: window }, logger, onLifecycle: lifecycle,
  });
  return { engine, transport, logger, lifecycle };
}

afterEach(() => vi.useRealTimers());

describe("fix17 seal verification", () => {
  it.each(["正文终值", ""])("logs both steps and verifies closure (answer=%s)", async (answer) => {
    const { engine, transport, logger } = setup();
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("answer.final", { text: answer, model: "test-model" }));
      const writes = transport.calls.filter((c) => c.op.startsWith("cardkit") && c.op !== "cardkitCreate");
      expect(writes.map((c) => c.op)).toEqual([
        ...(answer ? ["cardkitStreamElement"] : []), "cardkitCloseStreaming", "cardkitVerifyClosed",
      ]);
      const seqs = writes.map((c) => (c.args as { sequence: number }).sequence);
      expect(seqs).toEqual(answer ? [1, 2, 3] : [1, 2]);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(`result=${answer ? "ok" : "skipped_empty"}`));
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("streaming=false footer=true stop=false"));
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("verified=streaming_closed"));
      expect(logger.error).not.toHaveBeenCalled();
    } finally { await engine.close(); }
  });

  it("PUT code 0 but still streaming retries exactly once with fresh seq and the same sealed card", async () => {
    const { engine, transport, logger } = setup();
    vi.spyOn(transport, "cardkitVerifyClosed").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      await engine.submit(frame("turn.start"));
      expect((await engine.submit(frame("answer.final", { text: "最终正文" }))).verdict).toBe("consumed");
      const closes = transport.callsOf("cardkitCloseStreaming") as { card: unknown; sequence: number }[];
      expect(closes.map((c) => c.sequence)).toEqual([2, 4]); // seq 3 used by probe
      expect(closes[1]!.card).toEqual(closes[0]!.card);
      expect(transport.counts.cardkitStreamElement).toBe(1);
      expect(transport.counts.cardkitReopenStreaming ?? 0).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("streaming_still_open"));
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.info.mock.calls.filter(([s]) => String(s).includes("card sealed"))).toHaveLength(1);
    } finally { await engine.close(); }
  });

  it.each(["still_open", "verify_error", "close_error"])("persistent %s emits explicit error, never logs sealed or duplicates answer", async (failure) => {
    const { engine, transport, logger, lifecycle } = setup();
    const verify = vi.spyOn(transport, "cardkitVerifyClosed");
    if (failure === "still_open") verify.mockResolvedValue(false);
    if (failure === "verify_error") verify.mockRejectedValue(new Error("probe offline"));
    if (failure === "close_error") transport.failOn("cardkitCloseStreaming", new FeishuError("conflict", CODE.SEQ_CONFLICT));
    try {
      await engine.submit(frame("turn.start"));
      const ack = await engine.submit(frame("answer.final", { text: "最终正文" }));
      expect(ack).toMatchObject({ verdict: "consumed", detail: "seal_close_unconfirmed" });
      expect(transport.counts.cardkitCloseStreaming).toBe(2);
      expect(verify).toHaveBeenCalledTimes(failure === "close_error" ? 0 : 2);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("close_unconfirmed after=2"));
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("card sealed"));
      expect(lifecycle).toHaveBeenCalledWith(expect.objectContaining({ type: "internal_error", detail: "seal_close_unconfirmed" }));
      expect(transport.counts.cardkitStreamElement).toBe(1);
      expect(transport.callsOf("sendText")).toEqual([]);
      expect(engine.presentation("oc_test", "t1")).toEqual({ text: "最终正文", pending: false });
      // Terminal cleanup avoids wedging subsequent turns; failed seal is retained explicitly.
      await engine.submit(frame("turn.start", {}, { turn: "t2" }));
      expect(transport.counts.cardkitCreate).toBe(2);
    } finally { await engine.close(); }
  });

  it("first close failure retries at seq+1 and is verified", async () => {
    const { engine, transport, logger } = setup();
    const close = vi.spyOn(transport, "cardkitCloseStreaming");
    transport.failOnce("cardkitCloseStreaming", new FeishuError("conflict", CODE.SEQ_CONFLICT));
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("answer.final", { text: "done" }));
      expect(close.mock.calls.map((args) => args[2])).toEqual([2, 3]);
      expect(transport.callsOf("cardkitVerifyClosed")[0]).toMatchObject({ sequence: 4 });
      expect(logger.error).not.toHaveBeenCalled();
    } finally { await engine.close(); }
  });

  it("answer failure is still fatal and cannot log sealed", async () => {
    const { engine, transport, logger } = setup();
    try {
      await engine.submit(frame("turn.start"));
      transport.failOn("cardkitStreamElement", new Error("answer offline"));
      expect((await engine.submit(frame("answer.final", { text: "done" }))).verdict).toBe("fallback");
      expect(transport.counts.cardkitCloseStreaming ?? 0).toBe(0);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("step=answer"));
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("card sealed"));
    } finally { await engine.close(); }
  });

  it.each(["idle_no_event", "abort_in_window", "abort_during_close"])("pause-window interrupt %s preserves verified sealing", async (mode) => {
    vi.useFakeTimers();
    const { engine, transport, logger } = setup(1);
    const interrupt = vi.fn(async () => {
      if (mode !== "idle_no_event") await engine.submit(frame("turn.abort", { reason: "user_stop" }));
    });
    const runtime = { capabilities: () => ({ interrupt: true }), interrupt } as unknown as AgentRuntime;
    const router = new SessionRouter({ engine, runtimes: new Map([["fake", runtime]]), defaultRuntime: "fake", log: logger });
    const stop = () => router.handleInbound({ v: 2, intent: "user.interrupt", frame_id: "stop-1", chat_id: "oc_test" });
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("answer.final", { text: "窗口内完整正文", model: "test-model" }));
      let release!: () => void;
      let interrupted: Promise<void> | undefined;
      if (mode === "abort_during_close") {
        const original = transport.cardkitCloseStreaming.bind(transport);
        vi.spyOn(transport, "cardkitCloseStreaming").mockImplementationOnce(async (...args) => {
          await original(...args);
          interrupted = stop(); // queues abort behind the in-flight seal
          await new Promise<void>((resolve) => { release = resolve; });
        });
        await vi.advanceTimersByTimeAsync(1000);
        expect(transport.counts.cardkitCloseStreaming).toBe(1);
        expect(transport.counts.cardkitVerifyClosed ?? 0).toBe(0);
        release();
      } else {
        await stop();
      }
      await vi.advanceTimersByTimeAsync(2000);
      await interrupted;
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(transport.counts.cardkitCloseStreaming).toBe(1);
      expect(transport.counts.cardkitVerifyClosed).toBe(1);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("verified=streaming_closed"));
      const card = JSON.stringify((transport.callsOf("cardkitCloseStreaming")[0] as { card: unknown }).card);
      expect(card).toContain("窗口内完整正文");
      expect(card).toContain("footer_note");
      expect(card).not.toContain("lsp_stop");
      expect(transport.callsOf("sendText")).toEqual([]);
    } finally { await engine.close(); }
  });
});

function realTransport(responses: (number | Error)[]) {
  const info = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: "private-tenant-token", expire: 7200 });
    }
    const next = responses.shift() ?? 0;
    if (next instanceof Error) throw next;
    return Response.json({ code: next, msg: next ? "test failure" : "ok", data: { receipt: "full-response-data", nested: { value: 42 } } });
  });
  const transport = new FeishuTransport({ appId: "app", appSecret: "private-app-secret" }, {
    fetch: fetcher, logger: { info }, retry: { maxRetries: 0 },
  });
  return { transport, info, fetcher };
}

describe("fix17 CardKit request visibility", () => {
  it("logs op, truncated card, seq and complete successful response for update/stream/reopen", async () => {
    const { transport, info } = realTransport([0, 0, 0]);
    const id = "123456789012-private-card-suffix";
    await transport.cardkitUpdate(id, {}, 7);
    await transport.cardkitStreamElement(id, "answer_content", "private answer", 8);
    await transport.cardkitReopenStreaming(id, {}, 9);
    for (const [op, seq] of [["cardkit_update", 7], ["cardkit_stream_element", 8], ["cardkit_reopen_streaming", 9]]) {
      expect(info).toHaveBeenCalledWith(`[transport] op=${op} card=123456789012 seq=${seq} request`);
      expect(info).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`op=${op} .*seq=${seq} response=.*"code":0.*"msg":"ok".*full-response-data.*42`)));
    }
    const logs = info.mock.calls.flat().join("\n");
    expect(logs).not.toContain("private-");
    expect(logs).not.toContain("private answer");
  });

  it.each([300317, new TypeError("offline")])("logs and propagates API/network error %s", async (failure) => {
    const { transport, info } = realTransport([failure]);
    await expect(transport.cardkitUpdate("card", {}, 5)).rejects.toThrow();
    expect(info).toHaveBeenCalledWith(expect.stringContaining("op=cardkit_update card=card seq=5 error="));
  });

  it.each([CODE.STREAMING_CLOSED, 0, CODE.SEQ_CONFLICT, CODE.STREAMING_TIMEOUT, new TypeError("offline")])(
    "only STREAMING_CLOSED confirms closure, with no reopen or seq recovery (%s)", async (code) => {
      const { transport, fetcher, info } = realTransport([code]);
      const probe = transport.cardkitVerifyClosed("card", "answer_content", "same final answer", 12);
      if (code === CODE.STREAMING_CLOSED) await expect(probe).resolves.toBe(true);
      else if (code === 0) await expect(probe).resolves.toBe(false);
      else await expect(probe).rejects.toThrow();
      const calls = fetcher.mock.calls.filter(([url]) => !String(url).includes("tenant_access_token"));
      expect(calls).toHaveLength(1);
      expect(JSON.parse(String(calls[0]![1]?.body))).toEqual({ content: "same final answer", sequence: 12 });
      expect(info).toHaveBeenCalledWith(expect.stringContaining("op=cardkit_verify_closed card=card seq=12"));
    },
  );
});

describe("fix17 ignored PUT integration", () => {
  it("code 0 close with no effect is detected through real transport, then repaired", async () => {
    let closed = false;
    let closes = 0;
    const requests: { path: string; sequence: number }[] = [];
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn() };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/tenant_access_token/internal")) {
        return Response.json({ code: 0, tenant_access_token: "token", expire: 7200 });
      }
      const body = JSON.parse(String(init?.body));
      if (init?.method === "PUT") requests.push({ path, sequence: body.sequence });
      if (path.endsWith("/cards/card-1")) {
        expect(JSON.parse(body.card.data).config.streaming_mode).toBe(false);
        closes += 1;
        closed = closes >= 2; // first update accepted but not applied
      }
      if (path.endsWith("/content") && closed) {
        return Response.json({ code: CODE.STREAMING_CLOSED, msg: "streaming closed" });
      }
      return Response.json({ code: 0, msg: "ok", data: { card_id: "card-1", message_id: "message-1", receipt: closes } });
    });
    const transport = new FeishuTransport({ appId: "app", appSecret: "secret" }, {
      fetch: fetcher, logger, retry: { maxRetries: 0 },
    });
    const engine = new StreamingEngine(transport, { settings: { clarifyWindowSec: 0 }, logger });
    try {
      await engine.submit(frame("turn.start"));
      const ack = await engine.submit(frame("answer.final", { text: "complete answer", model: "model" }));
      expect(ack.verdict).toBe("consumed");
      expect(closes).toBe(2);
      expect(requests.map((r) => r.sequence)).toEqual([1, 2, 3, 4, 5]);
      expect(requests.map((r) => r.path.endsWith("/content"))).toEqual([true, false, true, false, true]);
      expect(info).toHaveBeenCalledWith(expect.stringContaining('seq=2 response={"code":0,"msg":"ok","data":{"card_id":"card-1","message_id":"message-1","receipt":1}'));
      expect(info).toHaveBeenCalledWith(expect.stringContaining("seq=3 attempt=1 confirmed=false"));
      expect(info).toHaveBeenCalledWith(expect.stringContaining("seq=5 attempt=2 confirmed=true"));
      expect(info.mock.calls.filter(([s]) => String(s).includes("card sealed"))).toHaveLength(1);
      expect(logger.error).not.toHaveBeenCalled();
    } finally { await engine.close(); }
  });
});
