import { describe, expect, it } from "vitest";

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

describe("错误分类（知识冻结原样）", () => {
  it("200860 体积超限不重试，即使它在瞬态集合之外", () => {
    expect(isTransientError(new FeishuError("too big", CODE.CARD_SIZE))).toBe(false);
  });

  it("230099 按 ErrCode 子码裁决：11310/200860 不可重试，其余可重试", () => {
    expect(isTransientError(new FeishuError("ErrCode: 11310", CODE.CONTENT_FAILED))).toBe(false);
    expect(isTransientError(new FeishuError("ErrCode: 200860", CODE.CONTENT_FAILED))).toBe(false);
    expect(isTransientError(new FeishuError("ErrCode: 1663", CODE.CONTENT_FAILED))).toBe(true);
  });

  it("200937 卡级频控与 99991400 都算瞬态但限频分道", () => {
    expect(isTransientError(new FeishuError("frequent", CODE.CARD_RATE_LIMIT))).toBe(true);
    expect(isRateLimitError(new FeishuError("rate", CODE.RATE_LIMIT))).toBe(true);
    expect(isRateLimitError(new FeishuError("frequent", CODE.CARD_RATE_LIMIT))).toBe(false);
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
