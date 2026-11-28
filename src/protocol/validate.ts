import {
  InboundIntent,
  OutboundEvent,
  PROTOCOL_VERSION,
  TURN_SCOPED,
  type Envelope,
  type InboundEnvelope,
  type OutboundEnvelope,
  type Ack,
} from "./types.js";

/**
 * 信封校验（01-protocol §2/§7）：坏帧返回错误对象而不是抛异常。
 *
 * 红线：任何解析失败都不能击穿消费循环——出站帧得到 `fallback` 回执
 * （接入方原生投递），入站帧得到无效标记（Edge 直接丢弃并记日志）。
 */

const KNOWN_OUTBOUND: ReadonlySet<string> = new Set(Object.values(OutboundEvent));
const KNOWN_INBOUND: ReadonlySet<string> = new Set(Object.values(InboundIntent));

export interface Invalid {
  ok: false;
  frameId: string;
  detail: string;
}

export type ParsedOutbound = { ok: true; value: OutboundEnvelope } | Invalid;
export type ParsedInbound = { ok: true; value: InboundEnvelope } | Invalid;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function frameIdOf(raw: unknown): string {
  return isObject(raw) ? str(raw.frame_id) : "";
}

/** 版本字段：v2 必填；v1 的帧（无 v 或 v=1）按 v2 出站子集接受，兼容期用。 */
function acceptVersion(raw: Record<string, unknown>): boolean {
  const v = raw.v;
  return v === undefined || v === 1 || v === PROTOCOL_VERSION;
}

export function parseOutbound(raw: unknown): ParsedOutbound {
  const fid = frameIdOf(raw);
  if (!isObject(raw)) return { ok: false, frameId: fid, detail: "invalid_envelope:not_an_object" };
  if (!acceptVersion(raw)) {
    return { ok: false, frameId: fid, detail: `invalid_envelope:unsupported_version:${String(raw.v)}` };
  }
  const event = str(raw.event);
  if (!event) return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:event" };
  if (!KNOWN_OUTBOUND.has(event)) {
    return { ok: false, frameId: fid, detail: `unknown_event:${event}` };
  }
  if (!fid) return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:frame_id" };
  const chatId = str(raw.chat_id);
  if (!chatId) return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:chat_id" };
  const turnId = raw.turn_id === undefined || raw.turn_id === null ? "" : raw.turn_id;
  if (typeof turnId !== "string") {
    return { ok: false, frameId: fid, detail: "invalid_envelope:invalid_field:turn_id" };
  }
  if (TURN_SCOPED.has(event) && !turnId) {
    return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:turn_id" };
  }
  if (!isObject(raw.payload)) {
    return { ok: false, frameId: fid, detail: "invalid_envelope:invalid_field:payload" };
  }
  const seq = raw.seq;
  if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0)) {
    return { ok: false, frameId: fid, detail: "invalid_envelope:invalid_field:seq" };
  }
  return {
    ok: true,
    value: {
      v: PROTOCOL_VERSION,
      event: event as OutboundEnvelope["event"],
      frame_id: fid,
      chat_id: chatId,
      turn_id: turnId,
      thread_id: str(raw.thread_id) || undefined,
      ts: typeof raw.ts === "number" ? raw.ts : undefined,
      seq: typeof seq === "number" ? seq : undefined,
      payload: raw.payload,
    },
  };
}

export function parseInbound(raw: unknown): ParsedInbound {
  const fid = frameIdOf(raw);
  if (!isObject(raw)) return { ok: false, frameId: fid, detail: "invalid_envelope:not_an_object" };
  if (!acceptVersion(raw)) {
    return { ok: false, frameId: fid, detail: `invalid_envelope:unsupported_version:${String(raw.v)}` };
  }
  const intent = str(raw.intent);
  if (!intent) return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:intent" };
  if (!KNOWN_INBOUND.has(intent)) {
    return { ok: false, frameId: fid, detail: `unknown_intent:${intent}` };
  }
  if (!fid) return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:frame_id" };
  const chatId = str(raw.chat_id);
  if (!chatId) return { ok: false, frameId: fid, detail: "invalid_envelope:missing_field:chat_id" };
  return {
    ok: true,
    value: {
      v: PROTOCOL_VERSION,
      intent: intent as InboundEnvelope["intent"],
      frame_id: fid,
      chat_id: chatId,
      thread_id: str(raw.thread_id) || undefined,
      message_id: str(raw.message_id) || undefined,
      sender_id: str(raw.sender_id) || undefined,
      text: str(raw.text),
      attachments: Array.isArray(raw.attachments) ? (raw.attachments as InboundEnvelope["attachments"]) : undefined,
      reply_to: str(raw.reply_to) || undefined,
      command: isObject(raw.command)
        ? { name: str(raw.command.name), args: str(raw.command.args) }
        : undefined,
      interaction: isObject(raw.interaction)
        ? {
            request_id: str(raw.interaction.request_id),
            choice: str(raw.interaction.choice) || undefined,
            text: str(raw.interaction.text) || undefined,
          }
        : undefined,
      ts: typeof raw.ts === "number" ? raw.ts : undefined,
    },
  };
}

/** 错误对象（HTTP 400 body / WS error 帧 / stdio 错误行三形同源）。 */
export function wireError(detail: string, frameId = ""): Record<string, unknown> {
  const body: Record<string, unknown> = { v: PROTOCOL_VERSION, event: "error", detail };
  if (frameId) body.frame_id = frameId;
  return body;
}

export function ackToWire(ack: Ack): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    frame_id: ack.frame_id,
    verdict: ack.verdict,
  };
  if (ack.message_id) payload.message_id = ack.message_id;
  if (ack.detail) payload.detail = ack.detail;
  return { v: PROTOCOL_VERSION, event: "frame.ack", payload };
}

export function fallbackAck(frameId: string, detail: string): Ack {
  return { frame_id: frameId, verdict: "fallback", detail };
}

export function consumedAck(frameId: string, detail?: string, messageId?: string): Ack {
  const ack: Ack = { frame_id: frameId, verdict: "consumed" };
  if (detail) ack.detail = detail;
  if (messageId) ack.message_id = messageId;
  return ack;
}

export function degradedAck(frameId: string, detail = "chat_degraded"): Ack {
  return { frame_id: frameId, verdict: "degraded", detail };
}

export function isEnvelope(x: unknown): x is Envelope {
  const out = parseOutbound(x);
  if (out.ok) return true;
  return parseInbound(x).ok;
}
