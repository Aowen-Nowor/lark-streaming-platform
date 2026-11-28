/**
 * Feishu Edge — 入站（长连接 + 卡片回调）+ 出站装配（01-protocol §3）。
 *
 * 三条必须知道的飞书事实（决定本文件形状）：
 * 1. 长连接（WSClient）**只支持事件订阅，不支持回调订阅** → 卡片按钮必须走
 *    HTTP 回调地址；所以 Edge 同时跑长连接与一个极小的 HTTP 端点。
 * 2. 长连接要求 **3 秒内**处理完，否则平台重推 → 入站只做解析/去重/入队，
 *    立刻返回，agent 跑多久都与它无关。
 * 3. 长连接是集群模式、不广播：同一 app 的多实例只有一个收到事件 → 部署
 *    契约是「同一 app 凭证单实例持连接」（docs/design/04-session.md §部署）。
 */

import { createDecipheriv, createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import * as Lark from "@larksuiteoapi/node-sdk";

import { InboundIntent, type InboundEnvelope } from "../protocol/types.js";

export interface EdgeOptions {
  appId: string;
  appSecret: string;
  domain?: string;
  /** 卡片回调验签材料（缺 verificationToken → 回调端点恒 503，fail-closed） */
  verificationToken?: string;
  encryptKey?: string;
  /** 卡片回调 HTTP 监听 */
  callbackPort?: number;
  callbackPath?: string;
  /** 是否启长连接（默认 true） */
  longConnection?: boolean;
  loggerLevel?: number;
  onInbound: (env: InboundEnvelope) => Promise<void>;
  onInteraction: (requestId: string, resolution: { choice?: string; text?: string }) => Promise<boolean>;
  onControl: (chatId: string, control: string, senderId?: string) => Promise<void>;
  log?: Pick<Console, "info" | "warn" | "error">;
}

export const CALLBACK_PATH = "/v1/feishu/callback";
const DEDUP_TTL_MS = 600_000;
const MAX_DEDUP = 4096;

/** AES-256-CBC 解密（key = sha256(encrypt_key)，iv = 密文前 16B，PKCS7） */
export function decryptFeishuPayload(encryptB64: string, encryptKey: string): Record<string, unknown> {
  if (!encryptKey) throw new Error("encrypt_payload_without_key");
  const raw = Buffer.from(encryptB64, "base64");
  if (raw.length <= 16 || raw.length % 16 !== 0) throw new Error("encrypt_payload_bad_length");
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const iv = raw.subarray(0, 16);
  const data = raw.subarray(16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plain) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("encrypt_payload_not_an_object");
  }
  return parsed as Record<string, unknown>;
}

function textOfMessage(content: unknown): string {
  if (typeof content !== "string") return "";
  try {
    const parsed = JSON.parse(content) as { text?: string; content?: unknown };
    if (typeof parsed.text === "string") return parsed.text;
    if (Array.isArray(parsed.content)) {
      return parsed.content
        .map((c) => (typeof c === "object" && c !== null && (c as { text?: string }).text) || "")
        .join("");
    }
    return "";
  } catch {
    return "";
  }
}

/** `/agent codex` 之类的文本命令 → 平台命令；其余交给 agent */
function parseCommand(text: string): { name: string; args: string } | null {
  const m = /^\/([a-zA-Z_][\w-]*)\s*(.*)$/s.exec(text.trim());
  if (!m) return null;
  return { name: (m[1] ?? "").toLowerCase(), args: m[2] ?? "" };
}

export class FeishuEdge {
  private readonly opts: EdgeOptions;
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private ws: Lark.WSClient | null = null;
  private server: Server | null = null;
  private readonly seen = new Map<string, number>();
  private readonly client: Lark.Client;

  constructor(opts: EdgeOptions) {
    this.opts = opts;
    this.log = opts.log ?? console;
    this.client = new Lark.Client({
      appId: opts.appId,
      appSecret: opts.appSecret,
      domain: opts.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu,
    });
  }

  get larkClient(): Lark.Client {
    return this.client;
  }

  /** 启动长连接（事件订阅） */
  async startLongConnection(): Promise<void> {
    if (this.opts.longConnection === false) return;
    const dispatcher = new Lark.EventDispatcher({
      ...(this.opts.encryptKey ? { encryptKey: this.opts.encryptKey } : {}),
      ...(this.opts.verificationToken ? { verificationToken: this.opts.verificationToken } : {}),
    }).register({
      "im.message.receive_v1": async (data) => {
        await this.onMessageEvent(data as unknown as Record<string, unknown>);
      },
      // 长连接不带回调；这里只防御：万一平台侧也推了卡片事件
      "card.action.trigger": async (data) => {
        await this.onCardAction(data as unknown as Record<string, unknown>);
      },
    });
    const ws = new Lark.WSClient({
      appId: this.opts.appId,
      appSecret: this.opts.appSecret,
      ...(this.opts.loggerLevel !== undefined ? { loggerLevel: this.opts.loggerLevel } : {}),
    });
    void ws.start({ eventDispatcher: dispatcher });
    this.ws = ws;
    this.log.info("[edge] Feishu long connection started");
  }

  /** 启动卡片回调 HTTP 端点（按钮点击唯一入口） */
  async startCallbacks(): Promise<void> {
    const port = this.opts.callbackPort ?? 7810;
    const path = this.opts.callbackPath ?? CALLBACK_PATH;
    const server = createServer((req, res) => {
      void this.handleHttp(req, res, path);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.log.info(`[edge] card callback endpoint listening 127.0.0.1:${port}${path}`);
  }

  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    this.ws = null;
  }

  // ── 入站 ────────────────────────────────────────────────────────────────

  private dedup(key: string): boolean {
    const now = Date.now();
    for (const [k, t] of this.seen) {
      if (now - t > DEDUP_TTL_MS) this.seen.delete(k);
    }
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    while (this.seen.size > MAX_DEDUP) {
      const first = this.seen.keys().next().value;
      if (first === undefined) break;
      this.seen.delete(first);
    }
    return false;
  }

  private async onMessageEvent(data: Record<string, unknown>): Promise<void> {
    const message = (data.message ?? {}) as Record<string, unknown>;
    const sender = ((data.sender as Record<string, unknown>) ?? {}) as Record<string, unknown>;
    const senderId = ((sender.sender_id as Record<string, unknown>) ?? {}).open_id;
    const chatId = typeof message.chat_id === "string" ? message.chat_id : "";
    const messageId = typeof message.message_id === "string" ? message.message_id : "";
    if (!chatId) return;
    if (messageId && this.dedup(messageId)) return;
    if (message.chat_type === "group") {
      const mentions = Array.isArray(message.mentions) ? message.mentions : [];
      if (mentions.length === 0) return; // 群聊默认要求 @ 机器人
    }
    const text = textOfMessage(message.content).replace(/@_user_\d+/g, "").trim();
    if (!text) return;

    const command = parseCommand(text);
    const base: InboundEnvelope = {
      v: 2,
      intent: InboundIntent.USER_MESSAGE,
      frame_id: `in_${messageId || Math.random().toString(36).slice(2, 10)}`,
      chat_id: chatId,
      message_id: messageId || undefined,
      sender_id: typeof senderId === "string" ? senderId : undefined,
      text,
      reply_to: message.parent_id && String(message.parent_id).startsWith("om_") ? String(message.parent_id) : undefined,
      ts: Date.now(),
    };
    const env: InboundEnvelope = command
      ? { ...base, intent: InboundIntent.USER_COMMAND, command }
      : base;

    // 立刻返回（3 秒红线）：真正处理在后台
    void this.opts.onInbound(env).catch((err: unknown) => {
      this.log.error(`[edge] inbound failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async onCardAction(data: Record<string, unknown>): Promise<void> {
    const event = (data.event ?? {}) as Record<string, unknown>;
    const action = (event.action ?? {}) as Record<string, unknown>;
    const value = (action.value ?? {}) as Record<string, unknown>;
    const operator = ((event.operator as Record<string, unknown>) ?? {}).open_id;
    const chatId = typeof event.chat_id === "string" ? String(event.chat_id) : "";

    if (typeof value.lsp_control === "string") {
      if (chatId) await this.opts.onControl(chatId, String(value.lsp_control), typeof operator === "string" ? operator : undefined);
      return;
    }
    const requestId =
      typeof value.request_id === "string"
        ? value.request_id
        : typeof value.clarify_id === "string"
          ? String(value.clarify_id)
          : "";
    if (!requestId) return;
    const choice =
      typeof value.lsp_interaction === "string"
        ? String(value.lsp_interaction)
        : typeof value.lsp_clarify_action === "string"
          ? String(value.lsp_clarify_action)
          : undefined;
    const inputValue = typeof action.input_value === "string" ? String(action.input_value) : undefined;
    const option = typeof action.option === "string" ? String(action.option) : undefined;
    await this.opts.onInteraction(requestId, {
      choice: choice ?? (option ? `option:${option}` : undefined),
      text: inputValue,
    });
  }

  // ── HTTP（卡片回调）─────────────────────────────────────────────────────

  private async handleHttp(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(payload);
    };
    if (req.method !== "POST" || !req.url?.startsWith(path)) {
      reply(404, { error: "not_found" });
      return;
    }
    if (!this.opts.verificationToken) {
      reply(503, { error: "feishu_callback_disabled: verification_token not configured" });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      reply(400, { error: "invalid_json" });
      return;
    }
    if (typeof body.encrypt === "string") {
      try {
        body = decryptFeishuPayload(body.encrypt, this.opts.encryptKey ?? "");
      } catch (err) {
        reply(403, { error: err instanceof Error ? err.message : "decrypt_failed" });
        return;
      }
    }
    const headerToken =
      typeof body.header === "object" && body.header !== null
        ? String((body.header as { token?: string }).token ?? "")
        : String(body.token ?? "");
    if (headerToken !== this.opts.verificationToken) {
      reply(403, { error: "verification_token_mismatch" });
      return;
    }
    if (body.type === "url_verification") {
      const challenge = typeof body.challenge === "string" ? body.challenge : "";
      if (!challenge) {
        reply(400, { error: "challenge_missing" });
        return;
      }
      reply(200, { challenge });
      return;
    }
    const eventType =
      typeof body.header === "object" && body.header !== null
        ? String((body.header as { event_type?: string }).event_type ?? "")
        : String(body.event_type ?? "");
    if (eventType !== "card.action.trigger") {
      reply(200, { ok: true, ignored: eventType || "no_event_type" });
      return;
    }
    await this.onCardAction(body);
    reply(200, { ok: true });
  }
}
