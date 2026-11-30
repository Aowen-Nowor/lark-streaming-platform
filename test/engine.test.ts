import { describe, expect, it, vi } from "vitest";

import { StreamingEngine } from "../src/engine/engine.js";
import { TurnPhase } from "../src/engine/state.js";
import { FeishuError, CODE } from "../src/transport/errors.js";
import { FeishuTransport } from "../src/transport/client.js";
import { FakeTransport, frame } from "./helpers.js";

function make(): { engine: StreamingEngine; transport: FakeTransport; clock: { t: number } } {
  const transport = new FakeTransport();
  const clock = { t: 1000 };
  const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
    clock: () => clock.t,
    settings: { clarifyWindowSec: 0, panelFlushSec: 0, gcSweepSec: 300 },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  return { engine, transport, clock };
}

describe("完整回合", () => {
  it.each([
    { replyTo: "om_trigger", expectedReplyCalls: 1, expectedSendCalls: 0 },
    { replyTo: undefined, expectedReplyCalls: 0, expectedSendCalls: 1 },
  ])("按触发消息锚定首卡且只调用相应发送接口：%j", async ({ replyTo, expectedReplyCalls, expectedSendCalls }) => {
    const { engine, transport } = make();
    try {
      await engine.submit(frame("turn.start", replyTo ? { reply_to: replyTo } : {}));

      expect(transport.counts.replyCardById ?? 0).toBe(expectedReplyCalls);
      expect(transport.counts.sendCardByIdToChat ?? 0).toBe(expectedSendCalls);
      if (replyTo) expect(transport.callsOf("replyCardById")[0]).toMatchObject({ messageId: replyTo });
    } finally {
      await engine.close();
    }
  });

  it("面板默认折叠设置同时控制流式更新和定稿卡", async () => {
    const transport = new FakeTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
      settings: { panelDefaultExpanded: true, clarifyWindowSec: 0, panelFlushSec: 0, gcSweepSec: 300 },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("tool.start", { tool: "terminal" }));
      const panelFrom = (card: unknown) =>
        ((card as { body: { elements: Record<string, unknown>[] } }).body.elements)
          .find((element) => element.tag === "collapsible_panel");
      const streamUpdate = transport.callsOf("cardkitUpdate").at(-1) as { card: unknown };
      expect(panelFrom(streamUpdate.card)).toMatchObject({ expanded: true });

      await engine.submit(frame("answer.final", { text: "done" }));
      const sealed = transport.callsOf("cardkitCloseStreaming").at(-1) as { card: unknown };
      expect(panelFrom(sealed.card)).toMatchObject({ expanded: true });
    } finally {
      await engine.close();
    }
  });

  it.each([false, true])("中断保留正文/面板、显示已停止并移除按钮（usage=%s）", async (withUsage) => {
    const { engine, transport, clock } = make();
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("reasoning.delta", { text: "秋天散文大纲" }));
      if (withUsage) {
        await engine.submit(frame("answer.delta", { delta: "秋风吹过田野。" }));
        await engine.submit(frame("usage", { input_tokens: 100, output_tokens: 66 }));
      }
      clock.t += 14.9;
      const ack = await engine.submit(frame("turn.abort", { reason: "user_stop" }));
      expect(ack.verdict).toBe("consumed");
      expect(transport.counts.cardkitCloseStreaming).toBe(1);
      const { card } = transport.callsOf("cardkitCloseStreaming")[0] as {
        card: { config: { streaming_mode: boolean }; body: { elements: Record<string, unknown>[] } };
      };
      expect(card.config.streaming_mode).toBe(false);
      const elements = card.body.elements;
      expect(elements.some((e) => e.element_id === "lsp_stop")).toBe(false);
      expect(JSON.stringify(card)).toContain("秋天散文大纲");
      const footer = elements.find((e) => e.element_id === "footer_note")!;
      expect(footer.content).toContain("took 14.9s");
      expect(footer.i18n_content).toMatchObject({
        zh_cn: expect.stringContaining("**已停止**"),
        zh_tw: expect.stringContaining("**已停止**"),
      });
      if (withUsage) {
        expect(JSON.stringify(card)).toContain("秋风吹过田野。");
        expect(footer.content).toContain("tokens 100↑/66↓");
      } else {
        expect(footer.content).not.toContain("tokens");
      }
      expect(engine.snapshotHealth(false).active_cards).toBe(0);
      // Different frame IDs reproduce adapter + stream-end duplicate aborts.
      const writes = transport.calls.length;
      expect((await engine.submit(frame("turn.abort", { reason: "user_stop" }))).verdict).toBe("consumed");
      expect(transport.calls).toHaveLength(writes);
      await engine.submit(frame("turn.start", {}, { turn: "t2" }));
      const newTurnWrites = transport.calls.length;
      expect((await engine.submit(frame("turn.abort", { reason: "user_stop" }))).verdict).toBe("consumed");
      expect(transport.calls).toHaveLength(newTurnWrites);
      expect(engine.snapshotHealth(false).active_cards).toBe(1);
    } finally {
      await engine.close();
    }
  });

  it("normal completion followed by late turn.abort is logged and never falls back to native text", async () => {
    const transport = new FakeTransport();
    const info = vi.fn();
    const warn = vi.fn();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
      settings: { clarifyWindowSec: 0, panelFlushSec: 0, gcSweepSec: 300 },
      logger: { info, warn, error: vi.fn() },
    });
    try {
      await engine.submit(frame("turn.start"));
      await engine.submit(frame("answer.final", { text: "完成的正文" }));
      const writes = transport.calls.length;
      const late = await engine.submit(frame("turn.abort", { reason: "user_stop" }));

      expect(late.verdict).toBe("consumed");
      expect(info).toHaveBeenCalledWith(expect.stringContaining("late turn.abort ignored"));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("fallback"));
      expect(transport.calls).toHaveLength(writes);
      expect(transport.callsOf("sendText")).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("200937 传输退避成功后引擎继续流式并定稿，不降级", async () => {
    let streamAttempts = 0;
    let streamingClosed = false;
    const delay = vi.fn(async (_ms: number) => undefined);
    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/auth/v3/tenant_access_token/internal")) {
        return Response.json({ code: 0, tenant_access_token: "token", expire: 7200 });
      }
      if (path.endsWith("/content") && streamingClosed) {
        return Response.json({ code: CODE.STREAMING_CLOSED, msg: "streaming closed" });
      }
      if (path.endsWith("/cards/card-1") && init?.body) {
        const body = JSON.parse(String(init.body));
        streamingClosed = JSON.parse(body.card.data).config.streaming_mode === false;
      }
      if (path.endsWith("/content") && ++streamAttempts <= 3) {
        return Response.json({ code: CODE.CARD_RATE_LIMIT, msg: "card updated too frequently" });
      }
      return Response.json({ code: 0, data: { card_id: "card-1", message_id: "message-1" } });
    });
    const transport = new FeishuTransport(
      { appId: "app-id", appSecret: "app-secret" },
      { fetch: mockFetch, retry: { delay } },
    );
    const engine = new StreamingEngine(transport, {
      settings: { clarifyWindowSec: 0, panelFlushSec: 0, gcSweepSec: 300 },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    try {
      expect((await engine.submit(frame("turn.start"))).verdict).toBe("consumed");
      expect((await engine.submit(frame("answer.delta", { delta: "你好" }))).verdict).toBe("consumed");
      expect((await engine.submit(frame("answer.final", { text: "你好世界" }))).verdict).toBe("consumed");
      expect(delay.mock.calls).toEqual([[1000], [3000], [6000]]);
      expect(transport.counts.cardkit_stream_element).toBeGreaterThanOrEqual(4);
      expect(transport.counts.cardkit_update).toBeGreaterThanOrEqual(1);
      expect(transport.counts.send_text).toBeUndefined();
    } finally {
      await engine.close();
    }
  });

  it("turn.start → delta → 面板 → final：恰好一卡、定稿关流式", async () => {
    const { engine, transport } = make();
    const start = await engine.submit(frame("turn.start", { title: "任务" }));
    expect(start.verdict).toBe("consumed");
    expect(start.message_id).toBeTruthy();

    const delta = await engine.submit(frame("answer.delta", { delta: "你好" }));
    expect(delta.verdict).toBe("consumed");

    const tool = await engine.submit(frame("tool.start", { tool: "terminal", preview: "ls" }));
    expect(tool.verdict).toBe("consumed");

    const fin = await engine.submit(frame("answer.final", { text: "你好世界" }));
    expect(fin.verdict).toBe("consumed");

    expect(transport.counts.cardkitCreate).toBe(1);
    expect(transport.counts.sendCardByIdToChat).toBe(1);
    expect(transport.counts.cardkitStreamElement).toBeGreaterThanOrEqual(2);
    expect(transport.counts.cardkitCloseStreaming).toBe(1);
    await engine.close();
  });

  it("200 个并发 answer.delta 合并为有界卡片更新且不击穿队列", async () => {
    const { engine, transport } = make();
    await engine.submit(frame("turn.start"));

    const pending = Array.from({ length: 200 }, (_, i) =>
      engine.submit(frame("answer.delta", { delta: String(i % 10) })),
    );
    const burstDepth = (engine.snapshotHealth(true).chats as Record<string, { queue_depth: number }>)["oc_test"]?.queue_depth;
    const acks = await Promise.all(pending);

    expect(acks.every((ack) => ack.verdict === "consumed")).toBe(true);
    expect(burstDepth).toBeLessThan(64);
    expect((engine.snapshotHealth(true).chats as Record<string, { queue_depth: number }>)["oc_test"]?.queue_depth).toBeLessThanOrEqual(1);
    expect(transport.counts.cardkitStreamElement).toBeLessThanOrEqual(2);
    expect((transport.callsOf("cardkitStreamElement").at(-1) as { content: string }).content).toBe(
      Array.from({ length: 200 }, (_, i) => String(i % 10)).join(""),
    );
    await engine.close();
  });

  it("reasoning.delta 仍立即生成面板行", async () => {
    const { engine, transport } = make();
    await engine.submit(frame("turn.start"));
    const ack = await engine.submit(frame("reasoning.delta", { text: "先分析条件" }));
    const chat = (engine.snapshotHealth(true).chats as Record<string, { panel_rows: number }>)["oc_test"];
    expect(ack.verdict).toBe("consumed");
    expect(chat?.panel_rows).toBe(1);
    expect(transport.counts.cardkitUpdate).toBeGreaterThanOrEqual(1);
    await engine.close();
  });

  it("turn.start 幂等：同 turn_id 不重复建卡", async () => {
    const { engine, transport } = make();
    await engine.submit(frame("turn.start", {}, { turn: "t1" }));
    const again = await engine.submit(frame("turn.start", {}, { turn: "t1" }));
    expect(again.verdict).toBe("consumed");
    expect(transport.counts.cardkitCreate).toBe(1);
    await engine.close();
  });

  it("跨回合迟到帧 fallback（永不误入新卡）", async () => {
    const { engine } = make();
    await engine.submit(frame("turn.start", {}, { turn: "t1" }));
    const stale = await engine.submit(frame("answer.delta", { delta: "x" }, { turn: "t_old" }));
    expect(stale.verdict).toBe("fallback");
    expect(stale.detail).toBe("no_active_card");
    await engine.close();
  });

  it("新 turn 打断旧回合：旧卡真落定后建新卡", async () => {
    const { engine, transport } = make();
    await engine.submit(frame("turn.start", {}, { turn: "t1" }));
    await engine.submit(frame("answer.delta", { delta: "a" }, { turn: "t1" }));
    await engine.submit(frame("turn.start", {}, { turn: "t2" }));
    expect(transport.counts.cardkitCloseStreaming).toBe(1);
    expect(transport.counts.cardkitCreate).toBe(2);
    await engine.close();
  });
});

describe("降级红线", () => {
  it("建卡失败 → fallback + chat 降级 + 后续帧 degraded", async () => {
    const { engine, transport, clock } = make();
    transport.failOn("cardkitCreate", new FeishuError("nope", CODE.CARD_SIZE));
    const ack = await engine.submit(frame("turn.start"));
    expect(ack.verdict).toBe("fallback");
    expect(ack.detail).toBe("create_failed:200860");

    const next = await engine.submit(frame("answer.delta", { delta: "x" }));
    expect(next.verdict).toBe("degraded");

    // 冷却期满后下一帧即静默探测
    clock.t += 31;
    transport.clearFailures();
    const probe = await engine.submit(frame("turn.start", {}, { turn: "t2" }));
    expect(probe.verdict).toBe("consumed");
    await engine.close();
  });
});

describe("交互（澄清 / 审批）", () => {
  it("clarify.request → PAUSED；回答后收口并续流", async () => {
    const { engine, transport } = make();
    await engine.submit(frame("turn.start"));
    const req = await engine.submit(
      frame("interaction.requested", {
        interaction: { id: "r1", kind: "clarify", question: "选哪个？", options: [{ id: "0", label: "甲" }] },
      }),
    );
    expect(req.verdict).toBe("consumed");
    const box = (engine as unknown as { chats: Map<string, { turn: { phase: TurnPhase } }> }).chats.get("oc_test")!;
    expect(box.turn.phase).toBe(TurnPhase.PAUSED);
    expect(engine.resolveInteraction("r1")).not.toBeNull();

    const resolved = await engine.submit(frame("interaction.resolved", { request_id: "r1", choice: "option:0" }));
    expect(resolved.verdict).toBe("consumed");
    expect(box.turn.phase).toBe(TurnPhase.STREAMING);
    const update = transport.callsOf("cardkitUpdate").at(-1) as { card: unknown };
    expect(JSON.stringify(update.card)).toContain("Confirmed");
    await engine.close();
  });

  it("未知 requestId 的回答 → 不写卡（一次性过期语义）", async () => {
    const { engine, transport } = make();
    await engine.submit(frame("turn.start"));
    const before = transport.counts.cardkitUpdate ?? 0;
    expect(await engine.expireInteraction("nope")).toBe(false);
    expect(transport.counts.cardkitUpdate ?? 0).toBe(before);
    await engine.close();
  });

  it("续流失败回滚 PAUSED：交互卡不得谎报已确认，且仍可重试", async () => {
    const { engine, transport, clock } = make();
    await engine.submit(frame("turn.start"));
    await engine.submit(frame("answer.delta", { delta: "前段" }));
    await engine.submit(
      frame("interaction.requested", {
        interaction: { id: "r2", kind: "clarify", question: "选哪个？", options: [{ id: "0", label: "甲" }] },
      }),
    );
    const box = (engine as unknown as { chats: Map<string, { turn: { phase: TurnPhase } }> }).chats.get("oc_test")!;

    transport.failOn("cardkitStreamElement", new FeishuError("boom", CODE.CARD_SIZE));
    const failed = await engine.submit(frame("interaction.resolved", { request_id: "r2", choice: "option:0" }));
    expect(failed.verdict).toBe("fallback");
    expect(failed.detail?.startsWith("resume_failed")).toBe(true);
    // 回滚：仍 PAUSED、交互仍可解析（不是死路）
    expect(box.turn.phase).toBe(TurnPhase.PAUSED);
    expect(engine.resolveInteraction("r2")).not.toBeNull();
    // 交互卡没有被写成已确认
    const settled = transport
      .callsOf("cardkitUpdate")
      .map((c) => JSON.stringify((c as { card: unknown }).card))
      .some((json) => json.includes("Confirmed"));
    expect(settled).toBe(false);

    // 冷却期满 + 故障解除 → 重试成功并收口
    transport.clearFailures();
    clock.t += 31;
    const retry = await engine.submit(frame("interaction.resolved", { request_id: "r2", choice: "option:0" }));
    expect(retry.verdict).toBe("consumed");
    expect(box.turn.phase).toBe(TurnPhase.STREAMING);
    const last = transport.callsOf("cardkitUpdate").at(-1) as { card: unknown };
    expect(JSON.stringify(last.card)).toContain("Confirmed");
    await engine.close();
  });

  it("口令类永不落卡（fallback）", async () => {
    const { engine } = make();
    await engine.submit(frame("turn.start"));
    const ack = await engine.submit(
      frame("interaction.requested", { interaction: { id: "s1", kind: "secret", question: "sudo 密码" } }),
    );
    expect(ack.verdict).toBe("fallback");
    expect(ack.detail).toBe("secret_requires_private_flow");
    await engine.close();
  });
});

describe("回合外投递", () => {
  it("deliver 旁路建卡（不影响回合状态）", async () => {
    const { engine, transport } = make();
    const ack = await engine.submit(frame("deliver", { text: "索引完成", footer: { job_id: "job_1" } }, { turn: "" }));
    expect(ack.verdict).toBe("consumed");
    expect(transport.counts.deliverCard).toBe(1);
    await engine.close();
  });
});

describe("观测面", () => {
  it("health 默认只回汇总，verbose 才给明细", async () => {
    const { engine } = make();
    await engine.submit(frame("turn.start"));
    const summary = engine.snapshotHealth(false);
    expect(summary.chats).toBeUndefined();
    expect(summary.active_cards).toBe(1);
    const verbose = engine.snapshotHealth(true);
    expect((verbose.chats as Record<string, { turn_phase: string }>)["oc_test"]?.turn_phase).toBe("streaming");
    await engine.close();
  });
});
