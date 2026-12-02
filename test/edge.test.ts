import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

import * as Lark from "@larksuiteoapi/node-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CALLBACK_PATH, FeishuEdge } from "../src/feishu/edge.js";
import { StreamingEngine } from "../src/engine/engine.js";
import type { FeishuTransport } from "../src/transport/client.js";
import { SessionRouter } from "../src/session/router.js";
import type { AgentRuntime } from "../src/runtime/types.js";
import { dispatchControl } from "../src/cli.js";
import { renderInitialCard, DEFAULT_THEME } from "../src/render/index.js";
import { FakeTransport, frame as engineFrame } from "./helpers.js";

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

function setup(verificationToken: string | null = "test-token") {
  const onInbound = vi.fn(async () => undefined);
  const onInteraction = vi.fn(async (_id: string, _resolution: { choice?: string; text?: string }) => true);
  const onControl = vi.fn(async (_chatId: string, _control: string, _senderId?: string) => undefined);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const edge = new FeishuEdge({
    appId: "test-app", appSecret: "test-secret", verificationToken: verificationToken ?? undefined,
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

function controlValue(card: unknown, id: string): Record<string, string> {
  const elements = (card as { body: { elements: { element_id?: string; behaviors?: { type: string; value: Record<string, string> }[] }[] } }).body.elements;
  const behavior = elements.find((el) => el.element_id === id)?.behaviors?.[0];
  expect(behavior?.type).toBe("callback");
  expect(behavior?.value).toBeDefined();
  return behavior!.value;
}

describe("R2 Tier A rendered callbacks → SDK/HTTP → router → engine (offline injection)", () => {
  it.each(["ws", "http"] as const)("%s routes real control values and dropdown ordinal 0 through the complete local chain", async (entry) => {
    const { edge, onInteraction, onControl, log } = setup();
    const transport = new FakeTransport();
    const engine = new StreamingEngine(transport as unknown as FeishuTransport, {
      settings: { clarifyWindowSec: 0, panelFlushSec: 0 }, logger: log,
    });
    const respondInteraction = vi.fn(async () => {});
    const interrupt = vi.fn(async () => { await engine.submit(engineFrame("turn.abort", { reason: "user_stop" }, { chat: "oc-chat" })); });
    const runtime = { respondInteraction, interrupt, capabilities: () => ({ interrupt: true }) } as unknown as AgentRuntime;
    const router = new SessionRouter({ engine, runtimes: new Map([["test", runtime]]), defaultRuntime: "test", log });
    onInteraction.mockImplementation((id, resolution) => router.handleInteractionResponse(id, resolution));
    onControl.mockImplementation((chat, control, sender) => dispatchControl(control, chat, sender, (env) => router.handleInbound(env), log).then(() => undefined));
    const ws = entry === "ws" ? await startWs(edge) : undefined;
    let n = 0;
    const send = async (action: unknown) => {
      const body = callback({ action });
      body.header.event_id = `rendered-${++n}`;
      if (ws) {
        const data = frame(Buffer.from(JSON.stringify(body)), 0, 1);
        data.headers.find((h) => h.key === "message_id")!.value = `rendered-${n}`;
        await ws.socket.handleEventData(data);
        expect(ws.ack).toHaveBeenCalledTimes(n);
      } else expect((await http(edge, body)).writeHead).toHaveBeenCalledWith(200, expect.anything());
    };
    try {
      await engine.submit(engineFrame("turn.start", {}, { chat: "oc-chat" }));
      const interaction = { id: "render-q", kind: "clarify", question: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };
      await engine.submit(engineFrame("interaction.requested", { interaction }, { chat: "oc-chat" }));
      const pending = (transport.callsOf("deliverCard")[0] as { card: unknown }).card;
      const action = { value: controlValue(pending, "interaction_select"), option: "0" };
      await send(action);
      await vi.waitFor(() => expect(engine.resolveInteraction("render-q")).toBeNull());
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      expect(respondInteraction).toHaveBeenCalledWith("render-q", { choice: "option:0", text: undefined });
      expect(engine.presentation("oc-chat", "t1").pending).toBe(true);
      await send(action); // Duplicate after local settlement must not reach the runtime twice.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      await send({ value: controlValue(renderInitialCard(DEFAULT_THEME), "lsp_stop") });
      await vi.waitFor(() => expect(engine.presentation("oc-chat", "t1").pending).toBe(false));
      expect(interrupt).toHaveBeenCalledWith("oc-chat");
      expect(transport.counts.cardkitCloseStreaming).toBe(1);
      const closed = JSON.stringify(transport.callsOf("cardkitCloseStreaming")[0]);
      expect(closed).toContain("**Stopped**");
      expect(closed).not.toContain('"tag":"button"');
    } finally { await engine.close(); }
  });

  it.each([
    { id: "btn_opt_0", option: undefined, expected: "option:0" },
    { id: "btn_opt_1", option: undefined, expected: "option:1" },
    { id: "interaction_select", option: "0", expected: "option:0" },
    { id: "interaction_select", option: "1", expected: "option:1" },
    { id: "interaction_input", input_value: "typed answer", expected: "input" },
    { id: "btn_allow", expected: "allow", approval: true },
    { id: "btn_deny", expected: "deny", approval: true },
  ])("rendered $id carries the correct resolution through installed SDK", async ({ id, option, input_value, expected, approval }) => {
    const { renderInteractionPending } = await import("../src/render/clarify.js");
    const { edge, onInteraction } = setup();
    const { socket } = await startWs(edge);
    const card = renderInteractionPending({ id: "rendered-q", kind: approval ? "approval" : "clarify", question: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }, DEFAULT_THEME);
    await socket.handleEventData(frame(Buffer.from(JSON.stringify(callback({ action: {
      value: controlValue(card, id), ...(option === undefined ? {} : { option }), ...(input_value ? { input_value } : {}),
    } }))), 0, 1));
    expect(onInteraction).toHaveBeenCalledWith("rendered-q", { choice: expected, text: input_value });
  });

  it("HTTP without token fails closed; trusted SDK WS dispatch does not check a fabricated header token", async () => {
    const { edge, onInteraction } = setup(null);
    const body = callback({ action: { value: { request_id: "trusted-ws", lsp_interaction: "allow" } } });
    body.header.token = "not-an-http-credential";
    expect((await http(edge, body)).writeHead).toHaveBeenCalledWith(503, expect.anything());
    expect(onInteraction).not.toHaveBeenCalled();
    const { socket, ack } = await startWs(edge);
    await socket.handleEventData(frame(Buffer.from(JSON.stringify(body)), 0, 1));
    expect(onInteraction).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    // This documents the SDK's trusted-connection contract, NOT a live authentication test.
  });
});
