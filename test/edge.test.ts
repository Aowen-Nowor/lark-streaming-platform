import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

import * as Lark from "@larksuiteoapi/node-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CALLBACK_PATH, FeishuEdge } from "../src/feishu/edge.js";

// Exercise the installed SDK's real fragment merger, EventDispatcher and ACK path.
// Only network startup and outgoing frames are replaced; no Feishu credentials/network.
type SdkWs = {
  eventDispatcher: Lark.EventDispatcher;
  handleEventData: (frame: unknown) => Promise<void>;
  sendMessage: (frame: unknown) => void;
};
const clients: Lark.WSClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close({ force: true });
  vi.restoreAllMocks();
});

function setup() {
  const onInbound = vi.fn(async () => undefined);
  const onInteraction = vi.fn(async (_id: string, _resolution: { choice?: string; text?: string }) => true);
  const onControl = vi.fn(async (_chatId: string, _control: string, _senderId?: string) => undefined);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const edge = new FeishuEdge({
    appId: "test-app", appSecret: "test-secret", verificationToken: "test-token",
    onInbound, onInteraction, onControl, log,
  });
  return { edge, onInbound, onInteraction, onControl, log };
}

async function startWs(edge: FeishuEdge) {
  let socket: SdkWs | undefined;
  const ack = vi.fn();
  vi.spyOn(Lark.WSClient.prototype, "start").mockImplementation(async function (this: Lark.WSClient, params) {
    clients.push(this);
    socket = this as unknown as SdkWs;
    socket.eventDispatcher = params.eventDispatcher;
    socket.sendMessage = ack;
  });
  await edge.startLongConnection();
  return { socket: socket!, ack };
}

function callback(event: Record<string, unknown>) {
  return {
    schema: "2.0",
    header: { event_type: "card.action.trigger", event_id: "ev-card", token: "test-token" },
    event: { operator: { open_id: "ou-user" }, context: { open_chat_id: "oc-chat" }, ...event },
  };
}

function frame(payload: Uint8Array, seq: number, sum = 2) {
  return {
    headers: [
      { key: "type", value: "event" }, { key: "message_id", value: "ws-card" },
      { key: "trace_id", value: "trace-card" },
      { key: "sum", value: String(sum) }, { key: "seq", value: String(seq) },
    ],
    payload,
  };
}

async function http(edge: FeishuEdge, body: unknown) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: "POST", url: CALLBACK_PATH,
  }) as unknown as IncomingMessage;
  const writeHead = vi.fn();
  const end = vi.fn();
  const res = { writeHead, end } as unknown as ServerResponse;
  await (edge as unknown as {
    handleHttp(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>;
  }).handleHttp(req, res, CALLBACK_PATH);
  return { writeHead, end };
}

describe("FeishuEdge card.action.trigger", () => {
  it.each([
    { value: { request_id: "req-1", lsp_interaction: "allow" }, input_value: "批准说明", expected: { choice: "allow", text: "批准说明" } },
    { value: { request_id: "req-1" }, option: "2", input_value: "选项说明", expected: { choice: "option:2", text: "选项说明" } },
    { value: { clarify_id: "req-1", lsp_clarify_action: "input" }, input_value: "兼容澄清", expected: { choice: "input", text: "兼容澄清" } },
  ])("WS 分片经 SDK 展平后解析 choice/text，业务未完成仍发 ACK：$expected", async ({ expected, ...action }) => {
    const { edge, onInteraction } = setup();
    let finish!: (result: boolean) => void;
    onInteraction.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { socket, ack } = await startWs(edge);
    const bytes = Buffer.from(JSON.stringify(callback({ action })));
    const middle = Math.floor(bytes.length / 2);
    // DataCache.mergeData assembles by seq, not arrival order.
    await socket.handleEventData(frame(bytes.subarray(middle), 1));
    expect(ack).not.toHaveBeenCalled();
    expect(onInteraction).not.toHaveBeenCalled();
    const handling = socket.handleEventData(frame(bytes.subarray(0, middle), 0));
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onInteraction).toHaveBeenCalledTimes(1);
      expect(onInteraction).toHaveBeenCalledWith("req-1", expected);
      expect(ack).toHaveBeenCalledTimes(1);
      const response = ack.mock.calls[0]![0] as { payload: Uint8Array };
      expect(JSON.parse(Buffer.from(response.payload).toString())).toEqual({ code: 200 });
    } finally {
      finish?.(true);
      await handling;
    }
  });

  it.each([
    { context: { open_chat_id: "oc-chat" } },
    { context: undefined, chat_id: "oc-chat" },
    { context: undefined, open_chat_id: "oc-chat" },
  ])("WS 控制回调解析 operator/chat_id，停止操作不阻塞 ACK：%j", async (chat) => {
    const { edge, onControl, log } = setup();
    let finish!: () => void;
    onControl.mockImplementation(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    const { socket, ack } = await startWs(edge);
    const handling = socket.handleEventData(frame(Buffer.from(JSON.stringify(callback({
      ...chat, action: { value: { lsp_control: "stop" } },
    }))), 0, 1));
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onControl).toHaveBeenCalledTimes(1);
      expect(onControl).toHaveBeenCalledWith("oc-chat", "stop", "ou-user");
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining("control received ts="));
      expect(ack).toHaveBeenCalledTimes(1);
    } finally {
      finish?.();
      await handling;
    }
  });

  it("HTTP 备用入口继续验签、解析原始 event 包装，业务未完成也立即应答", async () => {
    const { edge, onInteraction, onControl } = setup();
    let finish!: (result: boolean) => void;
    onInteraction.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    try {
      const response = await http(edge, callback({
        action: { value: { request_id: "http-1", lsp_interaction: "input" }, input_value: "HTTP 输入" },
      }));
      expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
      expect(JSON.parse(response.end.mock.calls[0]![0] as string)).toEqual({ ok: true });
      expect(onInteraction).toHaveBeenCalledTimes(1);
      expect(onInteraction).toHaveBeenCalledWith("http-1", { choice: "input", text: "HTTP 输入" });
      await http(edge, callback({ action: { value: { lsp_control: "stop" } } }));
      expect(onControl).toHaveBeenCalledTimes(1);
      expect(onControl).toHaveBeenCalledWith("oc-chat", "stop", "ou-user");
    } finally {
      finish?.(true);
    }
  });

  it("HTTP token 错误不触发业务，URL challenge 仍可用", async () => {
    const { edge, onInteraction } = setup();
    const body = callback({ action: { value: { request_id: "bad" } } });
    body.header.token = "wrong";
    expect((await http(edge, body)).writeHead).toHaveBeenCalledWith(403, expect.anything());
    expect(onInteraction).not.toHaveBeenCalled();
    const response = await http(edge, { type: "url_verification", token: "test-token", challenge: "challenge-1" });
    expect(JSON.parse(response.end.mock.calls[0]![0] as string)).toEqual({ challenge: "challenge-1" });
  });

  it.each(["interaction", "control"] as const)("后台 %s 失败记日志，WS ACK 仍成功", async (kind) => {
    const { edge, onInteraction, onControl, log } = setup();
    const error = new Error("business failed");
    // Include synchronous throws as well as rejected business Promises.
    onInteraction.mockImplementation(() => { throw error; });
    onControl.mockRejectedValue(error);
    const { socket, ack } = await startWs(edge);
    const value = kind === "control" ? { lsp_control: "stop" } : { request_id: "req-1" };
    await socket.handleEventData(frame(Buffer.from(JSON.stringify(callback({ action: { value } }))), 0, 1));
    await vi.waitFor(() => expect(log.error).toHaveBeenCalledWith(`[edge] ${kind} failed: business failed`));
    expect(ack).toHaveBeenCalledTimes(1);
    expect(JSON.parse(Buffer.from(ack.mock.calls[0]![0].payload as Uint8Array).toString())).toEqual({ code: 200 });
  });
});

describe("FeishuEdge inbound message IDs", () => {
  it.each([
    { chat_type: "group", mentions: [{ key: "bot" }], chat_id: "oc-group" },
    { chat_type: "p2p", mentions: [], chat_id: "oc-dm" },
  ])("保留触发消息 ID，引用父消息只作为入站上下文：$chat_id", async ({ chat_type, mentions, chat_id }) => {
    const { edge, onInbound } = setup();
    const onMessageEvent = (edge as unknown as {
      onMessageEvent(data: Record<string, unknown>): Promise<void>;
    }).onMessageEvent.bind(edge);

    await onMessageEvent({
      message: {
        message_id: "om_trigger",
        parent_id: "om_parent",
        chat_id,
        chat_type,
        mentions,
        content: JSON.stringify({ text: "请回答" }),
      },
      sender: { sender_id: { open_id: "ou-user" } },
    });

    expect(onInbound).toHaveBeenCalledWith(expect.objectContaining({
      chat_id,
      message_id: "om_trigger",
      reply_to: "om_parent",
    }));
  });
});
