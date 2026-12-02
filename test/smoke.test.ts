import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSmoke } from "../scripts/smoke-feishu.js";
import { FeishuTransport } from "../src/transport/client.js";
import { CODE } from "../src/transport/errors.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(mode = "closed") {
  const calls: { path: string; body: Record<string, any> }[] = [];
  let closed = false;
  let closes = 0;
  let probes = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body));
    calls.push({ path, body });
    if (path.endsWith("/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: "test-token", expire: 7200 });
    }
    let code = 0;
    if (path.endsWith("/cards") && mode === "create_error") code = 12345;
    if (path.endsWith("/cards/card-1") && body.card) {
      const card = JSON.parse(body.card.data);
      if (card.config.streaming_mode === false) {
        closes += 1;
        closed = mode !== "still_open" && (mode !== "retry" || closes >= 2);
        if (mode === "close_error") code = 12345;
      }
    }
    if (path.endsWith("/content")) {
      if (closes > 0) {
        probes += 1;
        code = mode === "verify_error" ? 12345 : closed ? CODE.STREAMING_CLOSED : 0;
      } else if (mode === "answer_error" && String(body.content).endsWith("定稿。")) {
        code = 12345;
      }
    }
    if (path.endsWith("/reply") && mode === "anchor_error") code = 12345;
    return Response.json({ code, msg: code ? "test response" : "ok", data: { card_id: "card-1", message_id: "om_test" } });
  });
  const transport = new FeishuTransport({ appId: "test-app", appSecret: "test-secret" }, {
    fetch: fetcher, retry: { maxRetries: 0 },
  });
  return { transport, calls, stats: () => ({ closes, probes }) };
}

async function smoke(transport: FeishuTransport, anchor = "") {
  const pending = runSmoke(transport, "oc_test", 450, anchor);
  await vi.runAllTimersAsync();
  return pending;
}

describe("fix21 smoke through engine sealing", () => {
  it.each(["closed", "retry"])("writes three frames, panel and footer, then verifies 300309 (%s)", async (mode) => {
    const { transport, calls, stats } = setup(mode);
    const steps = await smoke(transport);
    expect(steps.every((s) => s.ok)).toBe(true);
    expect(stats()).toEqual(mode === "retry" ? { closes: 2, probes: 2 } : { closes: 1, probes: 1 });
    const writes = calls.filter((c) => typeof c.body.sequence === "number");
    expect(writes.map((c) => c.body.sequence)).toEqual(writes.map((_, i) => i + 1));
    const contents = writes.filter((c) => c.path.endsWith("/content")).map((c) => c.body.content);
    const final = "真飞书冒烟：打字机通道逐帧写入，这一行是第三帧。\n\n定稿。";
    expect(contents).toEqual([
      "真飞书冒烟：", "真飞书冒烟：打字机通道逐帧写入，",
      "真飞书冒烟：打字机通道逐帧写入，这一行是第三帧。", final, final,
      ...(mode === "retry" ? [final] : []),
    ]);
    const cards = writes.filter((c) => c.body.card).map((c) => JSON.parse(c.body.card.data));
    expect(cards).toHaveLength(mode === "retry" ? 3 : 2);
    expect(cards[0].config.streaming_mode).toBe(true);
    for (const text of ["ls -la", "检查一下目录结构", "读取仓库"]) expect(JSON.stringify(cards[0])).toContain(text);
    const sealed = cards[1];
    expect(sealed.config.streaming_mode).toBe(false);
    for (const text of ["footer_note", "l3-smoke", "120", "64", "定稿。"]) expect(JSON.stringify(sealed)).toContain(text);
    expect(JSON.stringify(sealed)).not.toContain("lsp_stop");
    if (mode === "retry") expect(cards[2]).toEqual(sealed);
    expect(steps.find((s) => s.name === "close_streaming(sealed)")?.detail).toContain("verified=streaming_closed");
    expect(calls.filter((c) => c.path.endsWith("/messages"))).toHaveLength(2); // 卡 + 原生文本
  });

  it.each(["still_open", "verify_error", "close_error"])("fails smoke when closure remains unconfirmed (%s)", async (mode) => {
    const { transport, stats } = setup(mode);
    const steps = await smoke(transport);
    expect(stats()).toEqual({ closes: 2, probes: mode === "close_error" ? 0 : 2 });
    expect(steps.filter((s) => !s.ok)).toEqual([
      expect.objectContaining({ name: "close_streaming(sealed)", detail: expect.stringContaining("seal_close_unconfirmed") }),
    ]);
    expect(steps.find((s) => s.name === "send_text(fallback)")?.ok).toBe(true);
  });

  it("fails smoke when the final answer cannot be delivered", async () => {
    const { transport, stats } = setup("answer_error");
    const steps = await smoke(transport);
    expect(steps.find((s) => s.name === "close_streaming(sealed)")).toMatchObject({ ok: false, detail: expect.stringContaining("final_answer_failed") });
    expect(stats()).toEqual({ closes: 0, probes: 0 });
  });

  it("stops after a failed turn creation", async () => {
    const { transport, calls } = setup("create_error");
    const steps = await smoke(transport);
    expect(steps).toEqual([expect.objectContaining({ name: "turn.start(create + send)", ok: false })]);
    expect(calls.some((c) => c.path.endsWith("/messages"))).toBe(false);
  });

  it.each(["closed", "anchor_error"])("preserves optional reply anchor validation (%s)", async (mode) => {
    const { transport, calls } = setup(mode);
    const steps = await smoke(transport, "om_anchor");
    expect(calls.some((c) => c.path.endsWith("/messages/om_anchor/reply"))).toBe(true);
    expect(steps.find((s) => s.name === "reply_card(anchor)")?.ok).toBe(mode === "closed");
    expect(steps.find((s) => s.name === "close_streaming(sealed)")?.ok).toBe(true);
  });
});
