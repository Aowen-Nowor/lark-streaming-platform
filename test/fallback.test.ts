import { describe, expect, it, vi } from "vitest";

import type { OutboundEnvelope } from "../src/protocol/types.js";
import { createSafeRuntimeEmit, FallbackTextAggregator } from "../src/runtime/fallback.js";
import { FeishuError, CODE } from "../src/transport/errors.js";

function answerDelta(index: number): OutboundEnvelope {
  return {
    v: 2,
    event: "answer.delta",
    frame_id: "f_" + index,
    chat_id: "oc_test",
    turn_id: "t1",
    payload: { delta: "x" },
  };
}

describe("fallback text", () => {
  it("200 个降级增量按回合合并，sendText 次数有界", async () => {
    const sendText = vi.fn(async (_chatId: string, _text: string) => "message");
    const fallback = new FallbackTextAggregator({ sendText }, { warn: () => undefined, error: () => undefined });
    const emit = createSafeRuntimeEmit({
      runtimeName: "test",
      submit: async (event) => ({ frame_id: event.frame_id, verdict: "fallback" }),
      fallback,
      logger: { warn: () => undefined, error: () => undefined },
    });

    await Promise.all(Array.from({ length: 200 }, (_, i) => emit(answerDelta(i))));
    await fallback.flushAll();

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0]?.[1]).toBe("x".repeat(200));
  });

  it("sendText 抛 230020 时 emit 不抛，限频异常被记录并丢弃", async () => {
    const warn = vi.fn();
    const sendText = vi.fn(async () => {
      throw new FeishuError("This operation triggers the frequency limit", CODE.CHAT_RATE_LIMIT);
    });
    const fallback = new FallbackTextAggregator({ sendText }, { warn, error: () => undefined });
    const emit = createSafeRuntimeEmit({
      runtimeName: "test",
      submit: async (event) => ({ frame_id: event.frame_id, verdict: "fallback", detail: "stream_failed" }),
      fallback,
      logger: { warn: () => undefined, error: () => undefined },
    });

    await expect(emit(answerDelta(1))).resolves.toBeUndefined();
    await expect(fallback.flushAll()).resolves.toBeUndefined();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("引擎提交本身抛错也不会穿透 runtime emit", async () => {
    const fallback = new FallbackTextAggregator(
      { sendText: async () => "message" },
      { warn: () => undefined, error: () => undefined },
    );
    const emit = createSafeRuntimeEmit({
      runtimeName: "test",
      submit: async () => {
        throw new Error("temporary engine failure");
      },
      fallback,
      logger: { warn: () => undefined, error: () => undefined },
    });

    await expect(emit(answerDelta(2))).resolves.toBeUndefined();
    await fallback.flushAll();
  });
});

describe("fallback presentation reconciliation", () => {
  it.each(["完整答案", "完整"])("最终上卡文本为 %s 时仅发送缺失尾部，且不提前发送半截", async (shown) => {
    vi.useFakeTimers();
    const sendText = vi.fn(async () => "message");
    let presented = "";
    let pending = true;
    const fallback = new FallbackTextAggregator({ sendText }, console, 300,
      () => ({ text: presented, pending }));
    const emit = createSafeRuntimeEmit({ runtimeName: "test", fallback,
      logger: { warn: () => undefined, error: () => undefined },
      submit: async (ev) => ({ frame_id: ev.frame_id, verdict: ev.event === "answer.final" ? "consumed" : "fallback" }),
    });
    try {
      await emit({ ...answerDelta(1), payload: { delta: "完整" } });
      await vi.advanceTimersByTimeAsync(2000);
      expect(sendText).not.toHaveBeenCalled();
      await emit({ ...answerDelta(2), payload: { delta: "答案" } });
      await emit({ ...answerDelta(3), event: "answer.final", payload: { text: "完整答案" } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendText).not.toHaveBeenCalled();
      presented = shown;
      pending = false;
      await vi.advanceTimersByTimeAsync(500);
      if (shown === "完整答案") expect(sendText).not.toHaveBeenCalled();
      else {
        expect(sendText).toHaveBeenCalledTimes(1);
        expect(sendText).toHaveBeenCalledWith("oc_test", "答案");
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
