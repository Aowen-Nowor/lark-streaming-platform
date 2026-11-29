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
}

export class HermesRuntime extends BaseRuntime {
  readonly name = "hermes";
  private socket: SocketLike | null = null;
  private connecting: Promise<void> | null = null;
  private reconnects = 0;
  private closed = false;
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

  private async ensure(): Promise<void> {
    if (this.socket && this.socket.readyState === OPEN) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      const Ctor = socketCtor();
      const socket = new Ctor(this.opts.url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`hermes shell connect timeout: ${this.opts.url}`));
      }, 5000);
      timer.unref?.();
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        this.socket = socket;
        this.reconnects = 0;
        resolve();
      });
      socket.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`hermes shell connection error: ${String(ev)}`));
      });
      socket.addEventListener("message", (ev) => {
        void this.onMessage(String(ev.data));
      });
      socket.addEventListener("close", () => {
        this.socket = null;
        if (!this.closed && this.reconnects < (this.opts.maxReconnects ?? 5)) {
          this.reconnects += 1;
          this.ctx.log.warn(`[hermes] shell connection closed — reconnect #${this.reconnects}`);
        }
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private sendRaw(msg: Record<string, unknown>): void {
    this.socket?.send(JSON.stringify(msg));
  }

  async openSession(): Promise<void> {
    await this.ensure();
  }

  async send(input: InboundEnvelope): Promise<void> {
    await this.ensure();
    this.sendRaw({
      type: "inbound",
      intent: input.intent,
      chat_id: input.chat_id,
      thread_id: input.thread_id,
      message_id: input.message_id,
      sender_id: input.sender_id,
      text: input.text ?? "",
      attachments: input.attachments ?? [],
      reply_to: input.reply_to,
    });
  }

  override async steer(chatId: string, text: string): Promise<void> {
    await this.ensure();
    this.sendRaw({ type: "steer", chat_id: chatId, text });
  }

  override async interrupt(chatId: string): Promise<void> {
    await this.ensure();
    this.sendRaw({ type: "interrupt", chat_id: chatId });
  }

  override async respondInteraction(requestId: string, resolution: { choice?: string; text?: string }): Promise<void> {
    await this.ensure();
    this.sendRaw({ type: "interaction_response", request_id: requestId, choice: resolution.choice, text: resolution.text });
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      this.sendRaw({ type: "shutdown" });
    } catch {
      /* 已断开 */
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
    if (msg.type === "event") {
      const parsed = parseOutbound(msg.event);
      if (!parsed.ok) {
        this.ctx.log.warn(`[hermes] invalid outbound frame: ${parsed.detail}`);
        return;
      }
      const ev = parsed.value as OutboundEnvelope;
      if (
        ev.turn_id &&
        this.openedTurnByChat.get(ev.chat_id) !== ev.turn_id &&
        TURN_OPENING_EVENTS.has(ev.event)
      ) {
        await this.ctx.emit(this.frame(ev, OutboundEvent.TURN_START, ev.turn_id, {}));
        this.openedTurnByChat.set(ev.chat_id, ev.turn_id);
      }
      await this.ctx.emit(ev);
      return;
    }
    if (msg.type === "log" && typeof msg.message === "string") {
      this.ctx.log.info(`[hermes] ${msg.message}`);
    }
  }
}
