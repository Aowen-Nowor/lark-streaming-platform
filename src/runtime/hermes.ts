/**
 * Hermes runtime — 连本机 Python 壳（python/hermes-plugin）。
 *
 * 分工（03-runtimes §4.3）：Hermes 侧是进程内 Python 插件，负责「Hermes 这个
 * agent」；本文件是它对面的客户端。链路：
 *
 *   飞书 → 平台 Edge → 引擎/路由器 ──WS──▶ Python 壳 ──▶ Hermes agent
 *                                              ◀── 事件帧 ──
 *
 * 线上协议是 LSEP/2 出站信封的 JSON 行（与其它 runtime 同一套类型），因此
 * 新增字段不需要改这里。壳 → 本端的帧形如：
 *   {"type":"event","event":{...OutboundEnvelope}}
 */

import { OutboundEvent, type Capabilities, type InboundEnvelope, type OutboundEnvelope } from "../protocol/types.js";
import { parseOutbound } from "../protocol/validate.js";
import { BaseRuntime, type RuntimeContext } from "./types.js";

/** 只用到 WebSocket 的一小部分；用结构化类型避免依赖特定全局声明 */
interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void;
}

type SocketCtor = new (url: string) => SocketLike;

function socketCtor(): SocketCtor {
  const ctor = (globalThis as { WebSocket?: SocketCtor }).WebSocket;
  if (!ctor) throw new Error("hermes runtime: global WebSocket is unavailable (Node 22+ required)");
  return ctor;
}

const OPEN = 1;

/** 仅内容首帧可补开回合；usage / compaction / artifact 等收尾帧不可开卡。 */
const TURN_OPENING_EVENTS: ReadonlySet<OutboundEnvelope["event"]> = new Set([
  OutboundEvent.ANSWER_DELTA,
  OutboundEvent.ANSWER_SNAPSHOT,
  OutboundEvent.ANSWER_FINAL,
  OutboundEvent.REASONING_DELTA,
  OutboundEvent.THINKING_DELTA,
  OutboundEvent.TOOL_START,
  OutboundEvent.TOOL_UPDATED,
  OutboundEvent.INTERIM,
  OutboundEvent.NOTICE,
  OutboundEvent.FILE_CHANGED,
  OutboundEvent.PLAN_UPDATED,
  OutboundEvent.SUBAGENT_STARTED,
]);

const CAPS: Capabilities = {
  answerStream: "token",
  reasoning: true,
  toolEvents: true,
  toolArgs: "full",
  fileChanges: false,
  plan: false,
  subagents: true,
  interaction: { approval: true, question: true, secret: false },
  interrupt: true,
  steer: false,
  usage: true,
  compaction: true,
  attachments: "native",
  resume: true,
};

export interface HermesRuntimeOptions {
  /** Python 壳监听的地址，例如 ws://127.0.0.1:7811 */
  url: string;
  /** 断线重连上限（次）；超过后 runtime 标记不可用，核心走降级 */
  maxReconnects?: number;
  reconnectDelayMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  firstEventTimeoutMs?: number;
}

export class HermesRuntime extends BaseRuntime {
  readonly name = "hermes";
  private socket: SocketLike | null = null;
  private connecting: Promise<void> | null = null;
  private reconnects = 0;
  private closed = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setTimeout>;
  private pongTimer?: ReturnType<typeof setTimeout>;
  private pingId = 0;
  private awaitingPong?: number;
  private readonly seenSequences = new Map<string, number>();
  private readonly pendingInputs = new Map<string, { input: InboundEnvelope; timer: ReturnType<typeof setTimeout>; retried: boolean; delivered: boolean }>();
  private readonly openedTurnByChat = new Map<string, string>();

  constructor(
    ctx: RuntimeContext,
    private readonly opts: HermesRuntimeOptions,
  ) {
    super(ctx);
  }

  capabilities(): Capabilities {
    return CAPS;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    if (this.reconnects >= (this.opts.maxReconnects ?? 5)) {
      this.ctx.log.error(`[hermes] reconnect exhausted after ${this.reconnects} attempts`);
      return;
    }
    const delay = Math.min((this.opts.reconnectDelayMs ?? 250) * 2 ** this.reconnects, 5000);
    this.reconnects += 1;
    this.ctx.log.warn(`[hermes] reconnect #${this.reconnects} in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.ensure(true).catch((err: unknown) => {
        this.ctx.log.error(`[hermes] reconnect failed: ${String(err)}`);
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private stopHeartbeat(): void {
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.pongTimer);
    this.awaitingPong = undefined;
  }

  private startHeartbeat(socket: SocketLike): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setTimeout(() => {
      if (this.closed || this.socket !== socket) return;
      const id = ++this.pingId;
      this.awaitingPong = id;
      this.pongTimer = setTimeout(() => this.dropLink("heartbeat timeout"), this.opts.heartbeatTimeoutMs ?? 3000);
      this.pongTimer.unref?.();
      try { this.sendRaw({ type: "ping", id }); } catch { /* sendRaw starts recovery */ }
    }, this.opts.heartbeatIntervalMs ?? 5000);
    this.heartbeatTimer.unref?.();
  }

  private dropLink(reason: string): void {
    this.ctx.log.error(`[hermes] shell link unhealthy: ${reason}`);
    const socket = this.socket;
    this.socket = null;
    this.stopHeartbeat();
    socket?.close();
    this.scheduleReconnect();
  }

  private async ensure(reconnecting = false): Promise<void> {
    if (this.closed) throw new Error("hermes runtime is closed");
    if (this.socket?.readyState === OPEN) return;
    if (this.connecting) return this.connecting;
    if (!reconnecting && this.reconnects > 0 && this.reconnects >= (this.opts.maxReconnects ?? 5) && !this.reconnectTimer) {
      throw new Error("hermes reconnect limit reached");
    }
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = new (socketCtor())(this.opts.url);
      this.socket = socket;
      let opened = false;
      const fail = (reason: string) => {
        clearTimeout(timer);
        if (this.socket === socket) {
          this.socket = null;
          this.stopHeartbeat();
          this.scheduleReconnect();
        }
        reject(new Error(reason));
        socket.close();
      };
      const timer = setTimeout(() => fail(`hermes shell connect timeout: ${this.opts.url}`), 5000);
      timer.unref?.();
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        if (this.closed || this.socket !== socket) { socket.close(); return; }
        opened = true;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        this.reconnects = 0;
        this.ctx.log.info("[hermes] shell connected (bridge rebound)");
        this.startHeartbeat(socket);
        // A half-open socket can accept send() while losing the inbound itself.
        // Retry only unacknowledged delivery; Shell deduplicates message IDs.
        for (const pending of this.pendingInputs.values()) {
          if (!pending.delivered) {
            try { this.sendRaw(this.inboundMessage(pending.input)); } catch { break; }
          }
        }
        resolve();
      });
      socket.addEventListener("error", () => fail("hermes shell connection error"));
      socket.addEventListener("message", (ev) => {
        if (this.socket !== socket || this.closed) return;
        void this.onMessage(String(ev.data)).catch((err: unknown) => {
          this.ctx.log.error(`[hermes] receive failed: ${String(err)}`);
        });
      });
      socket.addEventListener("close", () => {
        clearTimeout(timer);
        if (!opened) reject(new Error("hermes shell closed before open"));
        if (this.socket !== socket) return;
        this.socket = null;
        this.stopHeartbeat();
        this.ctx.log.warn("[hermes] shell connection closed");
        this.scheduleReconnect();
      });
    }).catch((err: unknown) => {
      this.scheduleReconnect();
      throw err;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private sendRaw(msg: Record<string, unknown>): void {
    try {
      if (this.socket?.readyState !== OPEN) throw new Error("socket is not open");
      this.socket.send(JSON.stringify(msg));
    } catch (err) {
      this.ctx.log.error(`[hermes] send failed (${String(msg.type)}): ${String(err)}`);
      this.dropLink("send failed");
      throw err;
    }
  }

  private watchInput(input: InboundEnvelope, retried = false): void {
    const key = input.chat_id;
    const old = this.pendingInputs.get(key);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => {
      void this.inputTimedOut(key).catch((err: unknown) => {
        this.ctx.log.error(`[hermes] inbound watchdog failed: ${String(err)}`);
      });
    }, this.opts.firstEventTimeoutMs ?? 15000);
    timer.unref?.();
    this.pendingInputs.set(key, { input, timer, retried, delivered: retried ? (old?.delivered ?? false) : false });
  }

  private async inputTimedOut(key: string): Promise<void> {
    const pending = this.pendingInputs.get(key);
    if (!pending || this.closed) return;
    if (!pending.retried) {
      this.ctx.log.error(`[hermes] NO TURN EVENT for inbound ${pending.input.message_id} chat=${key}; forcing reconnect`);
      this.dropLink("inbound first-event timeout");
      // Delivery retries use message_id deduplication; running turns replay events.
      this.watchInput(pending.input, true);
      return;
    }
    this.pendingInputs.delete(key);
    this.ctx.log.error(`[hermes] inbound ${pending.input.message_id} still has no events after reconnect`);
    const turn = this.ctx.newTurnId();
    await this.ctx.emit(this.frame(pending.input, OutboundEvent.TURN_START, turn, {
      ...(pending.input.message_id?.startsWith("om_") ? { reply_to: pending.input.message_id } : {}),
    }));
    await this.ctx.emit(this.frame(pending.input, OutboundEvent.ANSWER_FINAL, turn, {
      text: "⚠️ 与 Hermes 的连接异常，本轮未收到回复。请稍后重试。",
    }));
  }

  async openSession(): Promise<void> {
    await this.ensure();
  }

  async send(input: InboundEnvelope): Promise<void> {
    await this.ensure();
    this.watchInput(input);
    this.sendRaw(this.inboundMessage(input));
  }

  private inboundMessage(input: InboundEnvelope): Record<string, unknown> {
    return {
      type: "inbound",
      intent: input.intent,
      chat_id: input.chat_id,
      thread_id: input.thread_id,
      message_id: input.message_id,
      sender_id: input.sender_id,
      text: input.text ?? "",
      attachments: input.attachments ?? [],
      reply_to: input.reply_to,
    };
  }

  override async steer(chatId: string, text: string): Promise<void> {
    await this.ensure();
    this.sendRaw({ type: "steer", chat_id: chatId, text });
  }

  override async interrupt(chatId: string): Promise<void> {
    this.ctx.log.info(`[hermes] interrupt requested ts=${new Date().toISOString()} chat=${chatId}`);
    try {
      await this.ensure();
      this.ctx.log.info(`[hermes] interrupt ensure ok ts=${new Date().toISOString()} chat=${chatId}`);
    } catch (err) {
      this.ctx.log.error(
        `[hermes] interrupt ensure failed ts=${new Date().toISOString()} chat=${chatId}: ${String(err)}`,
      );
      throw err;
    }
    const turnId = this.openedTurnByChat.get(chatId);
    const message: Record<string, unknown> = {
      type: "interrupt",
      chat_id: chatId,
      ...(turnId ? { turn_id: turnId } : {}),
    };
    try {
      this.sendRaw(message);
      this.ctx.log.info(
        `[hermes] interrupt sendRaw ok ts=${new Date().toISOString()} chat=${chatId} turn=${turnId ?? "<none>"}`,
      );
    } catch (err) {
      this.ctx.log.error(
        `[hermes] interrupt sendRaw failed ts=${new Date().toISOString()} chat=${chatId}: ${String(err)}`,
      );
      throw err;
    }
  }

  override async respondInteraction(requestId: string, resolution: { choice?: string; text?: string }): Promise<void> {
    await this.ensure();
    this.sendRaw({ type: "interaction_response", request_id: requestId, choice: resolution.choice, text: resolution.text });
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.stopHeartbeat();
    for (const pending of this.pendingInputs.values()) clearTimeout(pending.timer);
    this.pendingInputs.clear();
    if (this.socket?.readyState === OPEN) {
      try { this.socket.send(JSON.stringify({ type: "shutdown" })); } catch { /* disconnected */ }
    }
    this.socket?.close();
    this.socket = null;
    this.openedTurnByChat.clear();
  }

  private frame(
    input: Pick<OutboundEnvelope, "chat_id" | "thread_id">,
    event: OutboundEnvelope["event"],
    turnId: string,
    payload: Record<string, unknown>,
  ): OutboundEnvelope {
    return {
      v: 2,
      event,
      frame_id: `hermes_${Math.random().toString(36).slice(2, 12)}`,
      chat_id: input.chat_id,
      turn_id: turnId,
      thread_id: input.thread_id,
      ts: this.ctx.now(),
      payload,
    };
  }

  private async onMessage(raw: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.ctx.log.warn("[hermes] non-JSON frame from shell — ignored");
      return;
    }
    if (msg.type === "inbound_ack" && typeof msg.chat_id === "string") {
      const pending = this.pendingInputs.get(msg.chat_id);
      if (pending && pending.input.message_id === msg.message_id) pending.delivered = true;
      return;
    }
    if (msg.type === "pong" && msg.id === this.awaitingPong && this.socket) {
      this.startHeartbeat(this.socket);
      return;
    }
    if (msg.type === "event") {
      const parsed = parseOutbound(msg.event);
      if (!parsed.ok) {
        this.ctx.log.warn(`[hermes] invalid outbound frame: ${parsed.detail}`);
        return;
      }
      const ev = parsed.value as OutboundEnvelope;
      const stream = typeof msg.stream_id === "string" ? msg.stream_id : undefined;
      const seq = typeof msg.seq === "number" ? msg.seq : undefined;
      if (stream && seq !== undefined) {
        if (seq <= (this.seenSequences.get(stream) ?? 0)) {
          this.sendRaw({ type: "ack", stream_id: stream, seq });
          return;
        }
        // Reserve before awaiting engine I/O, preserving fix12's concurrent batching.
        this.seenSequences.set(stream, seq);
      }
      const pending = this.pendingInputs.get(ev.chat_id);
      const matchesPendingInput = pending !== undefined &&
        (msg.message_id === undefined || msg.message_id === pending.input.message_id);
      const replyTo = matchesPendingInput && pending.input.message_id?.startsWith("om_")
        ? pending.input.message_id
        : undefined;
      if (pending && matchesPendingInput && (ev.event === OutboundEvent.TURN_START || TURN_OPENING_EVENTS.has(ev.event) ||
          ev.event === OutboundEvent.TURN_ABORT || ev.event === OutboundEvent.TURN_ENDED)) {
        clearTimeout(pending.timer);
        this.pendingInputs.delete(ev.chat_id);
      }
      const outboundEvent = ev.event === OutboundEvent.TURN_START && replyTo && typeof ev.payload.reply_to !== "string"
        ? { ...ev, payload: { ...ev.payload, reply_to: replyTo } }
        : ev;
      if (
        ev.turn_id &&
        this.openedTurnByChat.get(ev.chat_id) !== ev.turn_id &&
        TURN_OPENING_EVENTS.has(ev.event)
      ) {
        // Reserve synchronously: WS callbacks overlap while card creation is
        // awaiting I/O. Enqueue start before content without delaying the first
        // content frame behind later callbacks (or synthesizing N duplicate starts).
        this.openedTurnByChat.set(ev.chat_id, ev.turn_id);
        void this.ctx.emit(this.frame(ev, OutboundEvent.TURN_START, ev.turn_id, {
          ...(replyTo ? { reply_to: replyTo } : {}),
        })).catch((err: unknown) => {
          this.ctx.log.error(`[hermes] turn.start emit failed: ${String(err)}`);
        });
      }
      if (ev.event === OutboundEvent.TURN_START && ev.turn_id) {
        this.openedTurnByChat.set(ev.chat_id, ev.turn_id);
      }
      // ACK wire receipt before async card I/O can reorder cumulative ACKs.
      if (stream && seq !== undefined) {
        try { this.sendRaw({ type: "ack", stream_id: stream, seq }); } catch { /* replay will be deduplicated */ }
      }
      await this.ctx.emit(outboundEvent);
      if (ev.event === OutboundEvent.ANSWER_FINAL || ev.event === OutboundEvent.TURN_ABORT ||
          ev.event === OutboundEvent.TURN_ENDED) {
        this.openedTurnByChat.delete(ev.chat_id);
      }
      return;
    }
    if (msg.type === "log" && typeof msg.message === "string") {
      this.ctx.log.info(`[hermes] ${msg.message}`);
    }
  }
}
