import { describe, expect, it, vi } from "vitest";

import { FeishuTransport } from "../src/transport/client.js";
import {
  CODE,
  FeishuError,
  isDefinitiveReplyAnchorError,
  isElementNotFoundError,
  isRateLimitError,
  isTransientError,
  parseApiResponse,
  sanitizeMessage,
} from "../src/transport/errors.js";
import { retryTransient } from "../src/transport/retry.js";
import { callWithSeqRecovery, isSeqConflict } from "../src/transport/seq.js";

const noSleep = async (): Promise<void> => undefined;

describe("tenant token", () => {
  it("读取顶层 token 和 expire，用于鉴权并按有效期刷新缓存", async () => {
    let now = 0;
    let tokenRequests = 0;
    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/auth/v3/tenant_access_token/internal")) {
        tokenRequests += 1;
        return Response.json({
          code: 0,
          msg: "ok",
          tenant_access_token: `token-${tokenRequests}`,
          expire: 600,
        });
      }
      return Response.json({ code: 0, data: { message_id: "message-1" } });
    });
    const transport = new FeishuTransport(
      { appId: "app-id", appSecret: "app-secret" },
      { fetch: mockFetch, now: () => now },
    );

    await expect(transport.sendText("chat-1", "hello")).resolves.toBe("message-1");
    expect(mockFetch.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: "Bearer token-1" });

    now = 299_999; // expire=600 秒，提前 300 秒刷新。
    await transport.sendText("chat-1", "cached");
    expect(tokenRequests).toBe(1);
    expect(mockFetch.mock.calls[2]?.[1]?.headers).toMatchObject({ Authorization: "Bearer token-1" });

    now = 300_000;
    await transport.sendText("chat-1", "refreshed");
    expect(tokenRequests).toBe(2);
    expect(mockFetch.mock.calls[4]?.[1]?.headers).toMatchObject({ Authorization: "Bearer token-2" });
  });
});

describe("IM uuid 幂等", () => {
  it.each(["sendCardByIdToChat", "replyCardById", "sendText"] as const)(
    "%s 在网络/瞬态重试和 token 刷新间复用 uuid，下一次投递换新 uuid",
    async (method) => {
      const requests: { url: URL; body: Record<string, unknown> }[] = [];
      let tokenRequests = 0;
      const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).endsWith("/auth/v3/tenant_access_token/internal")) {
          tokenRequests += 1;
          return Response.json({ code: 0, tenant_access_token: `token-${tokenRequests}`, expire: 7200 });
        }
        requests.push({ url: new URL(String(url)), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (requests.length === 1) throw new TypeError("connection reset after delivery");
        if (requests.length === 2) return Response.json({ code: 2200, msg: "transient" });
        if (requests.length === 3) return Response.json({ code: 99991663, msg: "token expired" });
        return Response.json({ code: 0, data: { message_id: "message-1" } });
      });
      const transport = new FeishuTransport(
        { appId: "app-id", appSecret: "app-secret" },
        { fetch: mockFetch, retry: { delay: noSleep } },
      );
      await expect(transport[method]("target-1", "content-1")).resolves.toBe("message-1");
      expect(tokenRequests).toBe(2);
      expect(requests).toHaveLength(4);
      const keys = requests.map(({ url, body }) => method === "replyCardById" ? body.uuid : url.searchParams.get("uuid"));
      expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(new Set(keys).size).toBe(1);
      for (const { url, body } of requests) {
        if (method === "replyCardById") {
          expect(url.pathname).toBe("/open-apis/im/v1/messages/target-1/reply");
          expect(url.searchParams.has("uuid")).toBe(false);
        } else {
          expect(url.searchParams.get("receive_id_type")).toBe("chat_id");
          expect(body).not.toHaveProperty("uuid");
        }
        expect(body.msg_type).toBe(method === "sendText" ? "text" : "interactive");
      }
      await transport[method]("target-1", "content-1");
      const last = requests.at(-1)!;
      expect(method === "replyCardById" ? last.body.uuid : last.url.searchParams.get("uuid")).not.toBe(keys[0]);
    },
  );
});

describe("错误分类（知识冻结原样）", () => {
  it("200860 体积超限不重试，即使它在瞬态集合之外", () => {
    expect(isTransientError(new FeishuError("too big", CODE.CARD_SIZE))).toBe(false);
  });

  it("230099 按 ErrCode 子码裁决：11310/200860 不可重试，其余可重试", () => {
    expect(isTransientError(new FeishuError("ErrCode: 11310", CODE.CONTENT_FAILED))).toBe(false);
    expect(isTransientError(new FeishuError("ErrCode: 200860", CODE.CONTENT_FAILED))).toBe(false);
    expect(isTransientError(new FeishuError("ErrCode: 1663", CODE.CONTENT_FAILED))).toBe(true);
  });

  it("200937 卡级频控与 99991400 都走限频退避", () => {
    expect(isTransientError(new FeishuError("frequent", CODE.CARD_RATE_LIMIT))).toBe(true);
    expect(isRateLimitError(new FeishuError("rate", CODE.RATE_LIMIT))).toBe(true);
    expect(isRateLimitError(new FeishuError("frequent", CODE.CARD_RATE_LIMIT))).toBe(true);
    expect(isTransientError(new FeishuError("chat rate limit", CODE.CHAT_RATE_LIMIT))).toBe(true);
    expect(isRateLimitError(new FeishuError("chat rate limit", CODE.CHAT_RATE_LIMIT))).toBe(true);
  });

  it("只有锚点确定性失效才允许换通道（Q10）", () => {
    expect(isDefinitiveReplyAnchorError(new FeishuError("x", CODE.REPLY_ANCHOR_INVALID))).toBe(true);
    expect(isDefinitiveReplyAnchorError(new FeishuError("x", 500))).toBe(false);
  });

  it("300315 + not find elementID 归为元素不存在，不是 schema 错", () => {
    expect(isElementNotFoundError(new FeishuError("not find elementID: answer", CODE.SCHEMA_ERROR))).toBe(true);
    expect(isElementNotFoundError(new FeishuError("bad schema", CODE.SCHEMA_ERROR))).toBe(false);
  });

  it("日志脱敏", () => {
    expect(sanitizeMessage("Bearer abcdefghijklmn")).toContain("***");
  });
});

describe("parseApiResponse", () => {
  it("code 缺失不当成功", () => {
    expect(() => parseApiResponse({ data: {} }, "op")).toThrow(/missing code/);
  });

  it("code 非整数包装成 FeishuError 而不是 TypeError", () => {
    expect(() => parseApiResponse({ code: "oops" }, "op")).toThrow(FeishuError);
  });

  it("业务码非 0 → 抛错并保留 code", () => {
    try {
      parseApiResponse({ code: 300317, msg: "conflict" }, "op");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FeishuError);
      expect((err as FeishuError).code).toBe(300317);
    }
  });
});

describe("retryTransient", () => {
  it.each([CODE.CARD_RATE_LIMIT, CODE.RATE_LIMIT, CODE.CHAT_RATE_LIMIT])("%i 按 1/3/6 秒退避", async (code) => {
    const delay = vi.fn(noSleep);
    let attempts = 0;
    await expect(retryTransient("limited", async () => {
      attempts += 1;
      throw new FeishuError("frequent", code);
    }, { delay })).rejects.toMatchObject({ code });
    expect(attempts).toBe(4);
    expect(delay.mock.calls).toEqual([[1000], [3000], [6000]]);
  });

  it("瞬态两次后成功（共 3 次调用）", async () => {
    let n = 0;
    const value = await retryTransient(
      "op",
      async () => {
        n += 1;
        if (n < 3) throw new FeishuError("boom", 2200);
        return "ok";
      },
      { delay: noSleep },
    );
    expect(value).toBe("ok");
    expect(n).toBe(3);
  });

  it("确定性错误立即上抛，不消耗重试", async () => {
    let n = 0;
    await expect(
      retryTransient(
        "op",
        async () => {
          n += 1;
          throw new FeishuError("too big", CODE.CARD_SIZE);
        },
        { delay: noSleep },
      ),
    ).rejects.toThrow();
    expect(n).toBe(1);
  });
});

describe("seq 自愈", () => {
  it("300317 → seq+1 重发成功", async () => {
    const state = { seq: 5 };
    const seen: number[] = [];
    await callWithSeqRecovery(state, async (seq) => {
      seen.push(seq);
      if (seen.length === 1) throw new FeishuError("conflict", CODE.SEQ_CONFLICT);
    }, { what: "test" });
    expect(seen).toEqual([5, 6]);
    expect(state.seq).toBe(6);
  });

  it("200850 有 reopen 时重开并刷新会话基线", async () => {
    const state = { seq: 1, streamSessionAt: 100 };
    let reopened = false;
    await callWithSeqRecovery(state, async (seq) => {
      if (!reopened) throw new FeishuError("expired", CODE.STREAMING_TIMEOUT);
      expect(seq).toBe(3);
    }, {
      what: "test",
      reopen: async () => {
        reopened = true;
      },
      clock: () => 999,
    });
    expect(state.streamSessionAt).toBe(999);
  });

  it("非自愈错误原样上抛", async () => {
    await expect(
      callWithSeqRecovery({ seq: 0 }, async () => {
        throw new FeishuError("nope", 500);
      }, { what: "test" }),
    ).rejects.toBeInstanceOf(FeishuError);
  });

  it("isSeqConflict 只认 300317", () => {
    expect(isSeqConflict(new FeishuError("x", CODE.SEQ_CONFLICT))).toBe(true);
    expect(isSeqConflict(new Error("x"))).toBe(false);
  });
});

describe("R2 CardKit wire and local rejection boundary", () => {
  it.each(["cardkitCreate", "cardkitUpdate", "cardkitCloseStreaming", "cardkitReopenStreaming"] as const)(
    "%s rejects oversized UTF-8 card before token or API IO", async (method) => {
      const fetcher = vi.fn<typeof fetch>();
      const transport = new FeishuTransport({ appId: "app", appSecret: "secret" }, { fetch: fetcher, logger: { info: () => {} } });
      const card = { text: "中".repeat(10_000) };
      const op = method === "cardkitCreate" ? transport.cardkitCreate(card) : transport[method]("card", card, 7);
      await expect(op).rejects.toMatchObject({ name: "CardSizeExceeded", limitBytes: 27_000 });
      expect(fetcher).not.toHaveBeenCalled();
      expect(transport.counts).toEqual({});
    },
  );

  it("close/reopen serialize complete render cards, and streaming writes keep element/sequence on wire", async () => {
    const { renderFullCard, renderSealedCard, DEFAULT_THEME } = await import("../src/render/index.js");
    const calls: { path: string; method: string | undefined; body: Record<string, unknown> }[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "offline-token", expire: 7200 });
      calls.push({ path, method: init?.method, body: JSON.parse(String(init?.body)) });
      return Response.json({ code: 0, data: {} });
    });
    const transport = new FeishuTransport({ appId: "app", appSecret: "secret" }, { fetch: fetcher, logger: { info: () => {} } });
    const state = { answer: "final 中", panelTitle: "panel", panelRows: [], footer: { isAborted: true } };
    const sealed = renderSealedCard(state, DEFAULT_THEME);
    const open = renderFullCard(state, DEFAULT_THEME);
    await transport.cardkitStreamElement("card", "answer", state.answer, 7);
    await transport.cardkitCloseStreaming("card", sealed, 8);
    await transport.cardkitReopenStreaming("card", open, 9);
    expect(calls).toEqual([
      { path: "/open-apis/cardkit/v1/cards/card/elements/answer/content", method: "PUT", body: { content: state.answer, sequence: 7 } },
      ...[sealed, open].map((card, i) => ({ path: "/open-apis/cardkit/v1/cards/card", method: "PUT", body: { card: { type: "card_json", data: JSON.stringify(card) }, sequence: 8 + i } })),
    ]);
    expect(JSON.parse((calls[1]!.body.card as { data: string }).data).config.streaming_mode).toBe(false);
    expect(JSON.parse((calls[2]!.body.card as { data: string }).data).config.streaming_mode).toBe(true);
  });

  it.each([CODE.ELEMENT_NOT_FOUND, CODE.ELEMENT_NOT_FOUND_ALT, CODE.SCHEMA_ERROR])(
    "element persistence race %s retries the same payload three times, then fails", async (code) => {
      const delay = vi.fn(noSleep);
      const writes: unknown[] = [];
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "offline-token", expire: 7200 });
        writes.push(JSON.parse(String(init?.body)));
        return Response.json({ code, msg: "not find elementID: answer" });
      });
      const transport = new FeishuTransport({ appId: "app", appSecret: "secret" }, { fetch: fetcher, retry: { delay } });
      await expect(transport.cardkitStreamElement("card", "answer", "text", 4)).rejects.toMatchObject({ code });
      expect(writes).toEqual(Array(4).fill({ content: "text", sequence: 4 }));
      expect(delay.mock.calls).toEqual([[200], [200], [200]]);
    },
  );

  it.each([[0, false], [CODE.STREAMING_CLOSED, true]] as const)(
    "seal verification maps only 300309 to confirmed closure (code=%i)",
    async (code, confirmed) => {
      const calls: { path: string; method: string | undefined; body: unknown }[] = [];
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).endsWith("/auth/v3/tenant_access_token/internal")) {
          return Response.json({ code: 0, tenant_access_token: "offline-token", expire: 7200 });
        }
        calls.push({ path: new URL(String(url)).pathname, method: init?.method, body: JSON.parse(String(init?.body)) });
        return Response.json({ code, msg: code === CODE.STREAMING_CLOSED ? "streaming closed" : "ok" });
      });
      const transport = new FeishuTransport(
        { appId: "app", appSecret: "secret" },
        { fetch: fetcher, retry: { delay: noSleep }, logger: { info: () => {} } },
      );

      await expect(transport.cardkitVerifyClosed("card-1", "answer", "final text", 12)).resolves.toBe(confirmed);
      expect(calls).toEqual([{
        path: "/open-apis/cardkit/v1/cards/card-1/elements/answer/content",
        method: "PUT",
        body: { content: "final text", sequence: 12 },
      }]);
      expect(transport.counts.cardkit_verify_closed).toBe(1);
      expect(transport.counts.cardkit_reopen_streaming ?? 0).toBe(0);
    },
  );

  it("seal verification propagates unexpected API failures instead of declaring closure", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/auth/v3/tenant_access_token/internal")
      ? Response.json({ code: 0, tenant_access_token: "offline-token", expire: 7200 })
      : Response.json({ code: 500, msg: "fixture failure" }));
    const transport = new FeishuTransport(
      { appId: "app", appSecret: "secret" },
      { fetch: fetcher, retry: { delay: noSleep }, logger: { info: () => {} } },
    );
    await expect(transport.cardkitVerifyClosed("card-1", "answer", "final text", 12)).rejects.toMatchObject({ code: 500 });
  });
});
