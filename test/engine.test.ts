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
  it("200937 传输退避成功后引擎继续流式并定稿，不降级", async () => {
    let streamAttempts = 0;
    const delay = vi.fn(async (_ms: number) => undefined);
    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/auth/v3/tenant_access_token/internal")) {
        return Response.json({ code: 0, tenant_access_token: "token", expire: 7200 });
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
