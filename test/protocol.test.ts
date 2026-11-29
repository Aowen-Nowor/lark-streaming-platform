import { describe, expect, it } from "vitest";

import { OutboundEvent } from "../src/protocol/types.js";
import { parseInbound, parseOutbound, ackToWire } from "../src/protocol/validate.js";

describe("出站信封校验", () => {
  it("接受 v1 帧并升格为 v2（兼容期）", () => {
    const parsed = parseOutbound({
      v: 1,
      event: OutboundEvent.ANSWER_DELTA,
      frame_id: "f1",
      chat_id: "oc_1",
      turn_id: "t1",
      payload: { delta: "x" },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.v).toBe(2);
  });

  it("未知事件 → 错误对象而不是抛异常", () => {
    const parsed = parseOutbound({ v: 2, event: "nope", frame_id: "f1", chat_id: "oc_1", payload: {} });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toBe("unknown_event:nope");
  });

  it("回合域事件缺 turn_id → 拒绝", () => {
    const parsed = parseOutbound({
      v: 2,
      event: OutboundEvent.ANSWER_DELTA,
      frame_id: "f1",
      chat_id: "oc_1",
      payload: { delta: "x" },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toBe("invalid_envelope:missing_field:turn_id");
  });

  it("deliver 允许缺 turn_id（回合外旁路）", () => {
    const parsed = parseOutbound({
      v: 2,
      event: OutboundEvent.DELIVER,
      frame_id: "f1",
      chat_id: "oc_1",
      payload: { text: "hi" },
    });
    expect(parsed.ok).toBe(true);
  });

  it("ack wire 形态与协议一致", () => {
    expect(ackToWire({ frame_id: "f1", verdict: "consumed", message_id: "om_1" })).toEqual({
      v: 2,
      event: "frame.ack",
      payload: { frame_id: "f1", verdict: "consumed", message_id: "om_1" },
    });
  });
});

describe("入站 intent 校验", () => {
  it("解析用户消息", () => {
    const parsed = parseInbound({
      v: 2,
      intent: "user.message",
      frame_id: "in_1",
      chat_id: "oc_1",
      text: "你好",
      message_id: "om_9",
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.text).toBe("你好");
  });

  it("未知 intent 拒绝", () => {
    const parsed = parseInbound({ intent: "user.explode", frame_id: "i", chat_id: "oc" });
    expect(parsed.ok).toBe(false);
  });
});
