/**
 * dsh（DeepSeek Harness）runtime — `dsh --profile sdk`（JSON-RPC over stdio）。
 *
 * 已核对（2026-12 官方仓库 packages/sdk/protocol）：
 * - 方法：initialize / session/prompt / session/query / session/resume /
 *   session/wait / shutdown；通知：session.event、session.status、
 *   subagent.started、subagent.finished；
 * - 服务端请求（需 initialize 时显式开启）：approval/request、user-question/ask；
 *   审批结果只有 `allowed-once | rejected | cancelled`，**fail-closed**；
 * - **没有 token 增量**：`session.event` 是已提交的会话事件，`assistant/message`
 *   是每次 provider 调用的完成锚点 → 本 runtime 声明 answerStream="message"；
 * - **没有 cancel/steer**：弃回合靠关进程 → interrupt/steer 不支持。
 *
 * 说话方式：卡片按「整条消息」替换（引擎侧节流），不是逐字打字机。
 */

import type { Capabilities, InboundEnvelope, OutboundEnvelope } from "../protocol/types.js";
import { spawnJsonRpc, type JsonRpcTransport } from "./jsonrpc.js";
import { BaseRuntime, type RuntimeContext } from "./types.js";

const CAPS: Capabilities = {
  answerStream: "message",
  reasoning: true,
  toolEvents: true,
  toolArgs: "preview",
  fileChanges: true,
  plan: true,
  subagents: true,
  interaction: { approval: true, question: true, secret: false },
  interrupt: false,
  steer: false,
  usage: true,
  compaction: true,
  attachments: "path",
  resume: true,
};

interface DshSessionEvent {
  type?: string;
  event?: { type?: string };
  [k: string]: unknown;
}

export class DshRuntime extends BaseRuntime {
  readonly name = "dsh";
  private rpc: JsonRpcTransport | null = null;
  private readonly sessions = new Map<string, string>();
  private readonly turns = new Map<string, string>();
  /** requestId → resolve（审批/提问的回答回填） */
  private readonly pendingAsks = new Map<string, (answer: unknown) => void>();

  constructor(ctx: RuntimeContext, private readonly opts: { cwd?: string; binary?: string } = {}) {
    super(ctx);
  }

  capabilities(): Capabilities {
    return CAPS;
  }

  private async ensure(): Promise<JsonRpcTransport> {
    if (this.rpc) return this.rpc;
    const rpc = spawnJsonRpc(this.opts.binary ?? "dsh", ["--profile", "sdk"], { cwd: this.opts.cwd });
    rpc.onServerRequest(async (method, params) => this.onServerRequest(method, params));
    rpc.onNotification((method, params) => this.onNotification(method, params));
    await rpc.request("initialize", {
      clientInfo: { name: "lark-streaming-platform", version: "0.0.1" },
      capabilities: { userQuestions: true },
      approvalRequests: true,
    });
    this.rpc = rpc;
    return rpc;
  }

  async openSession(chatId: string, threadId?: string): Promise<void> {
    const rpc = await this.ensure();
    if (this.sessions.has(chatId)) return;
    const res = (await rpc.request(threadId ? "session/resume" : "session/prompt", {
      ...(threadId ? { sessionId: threadId } : {}),
      workingDirectory: this.opts.cwd,
    })) as { sessionId?: string; session?: { id?: string } };
    const id = res.sessionId ?? res.session?.id;
    if (!id) throw new Error("dsh: session/prompt returned no session id");
    this.sessions.set(chatId, id);
  }

  async send(input: InboundEnvelope): Promise<void> {
    const rpc = await this.ensure();
    // 只按 chat 建/复用 dsh session：inbound 的 thread_id 是飞书话题 id。
    await this.openSession(input.chat_id);
    const sessionId = this.sessions.get(input.chat_id)!;
    const turnId = this.ctx.newTurnId();
    this.turns.set(input.chat_id, turnId);
    await this.ctx.emit(this.frame(input, "turn.start", turnId, {
      ...(input.message_id?.startsWith("om_") ? { reply_to: input.message_id } : {}),
    }));
    await rpc.request("session/prompt", { sessionId, prompt: input.text ?? "" });
  }

  override async respondInteraction(requestId: string, resolution: { choice?: string; text?: string }): Promise<void> {
    const resolve = this.pendingAsks.get(requestId);
    if (!resolve) return;
    this.pendingAsks.delete(requestId);
    const allow = resolution.choice === "allow" || resolution.choice?.startsWith("option:") || !!resolution.text;
    resolve({ outcome: allow ? "allowed-once" : "rejected" });
  }

  async close(): Promise<void> {
    try {
      await this.rpc?.request("shutdown", {}, 2000);
    } catch {
      /* 进程可能已退出 */
    }
    await this.rpc?.close();
    this.rpc = null;
  }

  private frame(
    input: InboundEnvelope,
    event: OutboundEnvelope["event"],
    turnId: string,
    payload: Record<string, unknown>,
  ): OutboundEnvelope {
    return {
      v: 2,
      event,
      frame_id: `dsh_${Math.random().toString(36).slice(2, 12)}`,
      chat_id: input.chat_id,
      turn_id: turnId,
      thread_id: input.thread_id,
      ts: this.ctx.now(),
      payload,
    };
  }

  private chatOf(sessionId: string): string | undefined {
    return [...this.sessions].find(([, id]) => id === sessionId)?.[0];
  }

  private async emitFor(chatId: string, event: OutboundEnvelope["event"], payload: Record<string, unknown>): Promise<void> {
    await this.ctx.emit({
      v: 2,
      event,
      frame_id: `dsh_${Math.random().toString(36).slice(2, 12)}`,
      chat_id: chatId,
      turn_id: this.turns.get(chatId) ?? "",
      ts: this.ctx.now(),
      payload,
    });
  }

  private async onServerRequest(method: string, params: unknown): Promise<unknown | undefined> {
    const p = (params ?? {}) as Record<string, unknown>;
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
    const chatId = this.chatOf(sessionId);
    if (!chatId) return { outcome: "unavailable" }; // fail-closed

    if (method === "approval/request") {
      const requestId = `appr_${Math.random().toString(36).slice(2, 10)}`;
      await this.emitFor(chatId, "interaction.requested", {
        interaction: {
          id: requestId,
          kind: "approval",
          question: String(p.reason ?? "允许执行这个工具调用吗？"),
          detail: [p.toolName, p.callId].filter(Boolean).join(" · "),
          options: [
            { id: "allow", label: "允许一次" },
            { id: "deny", label: "拒绝" },
          ],
          timeout_sec: 300,
        },
      });
      return new Promise<unknown>((resolve) => {
        this.pendingAsks.set(requestId, resolve);
      });
    }

    if (method === "user-question/ask") {
      const requestId = `ask_${Math.random().toString(36).slice(2, 10)}`;
      const questions = Array.isArray(p.questions) ? (p.questions as Record<string, unknown>[]) : [];
      const first = questions[0] ?? {};
      const options = Array.isArray(first.options)
        ? (first.options as unknown[]).map((o, i) => ({ id: String(i), label: typeof o === "string" ? o : JSON.stringify(o) }))
        : undefined;
      await this.emitFor(chatId, "interaction.requested", {
        interaction: {
          id: requestId,
          kind: "clarify",
          question: String(first.question ?? "agent 需要你的确认"),
          detail: typeof first.detail === "string" ? first.detail : undefined,
          options,
          multi_select: first.multiSelect === true,
          free_text: !options?.length,
          timeout_sec: 600,
        },
      });
      return new Promise<unknown>((resolve) => {
        this.pendingAsks.set(requestId, resolve);
      });
    }

    this.ctx.log.warn(`[dsh] unsupported server request ${method} — declining (fail-closed)`);
    return undefined;
  }

  private async onNotification(method: string, params: unknown): Promise<void> {
    if (method === "session.status") return;
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === "subagent.started" || method === "subagent.finished") {
      const chatId = this.chatOf(String(p.sessionId ?? ""));
      if (!chatId) return;
      await this.emitFor(chatId, method === "subagent.started" ? "subagent.started" : "subagent.finished", {
        id: String(p.subagentId ?? p.id ?? ""),
        role: String(p.role ?? ""),
        goal: String(p.goal ?? p.description ?? ""),
        status: String(p.status ?? (method === "subagent.started" ? "running" : "done")),
      });
      return;
    }
    if (method !== "session.event") return;

    const envelope = (p.event ?? p) as DshSessionEvent;
    const type = envelope.type ?? envelope.event?.type ?? "";
    const sessionId = String(p.sessionId ?? (envelope as { sessionId?: string }).sessionId ?? "");
    const chatId = this.chatOf(sessionId);
    if (!chatId || !type) return;

    const data = (envelope as { data?: Record<string, unknown> }).data ?? (envelope as Record<string, unknown>);
    switch (type) {
      case "assistant/message": {
        const text = extractText(data);
        if (text) await this.emitFor(chatId, "answer.snapshot", { text });
        const usage = extractUsage(data);
        if (usage) await this.emitFor(chatId, "usage", usage);
        return;
      }
      case "tool/call":
        await this.emitFor(chatId, "tool.start", {
          id: String(data.callId ?? data.id ?? ""),
          tool: String(data.toolName ?? data.name ?? "tool"),
          preview: String(data.args ?? data.preview ?? ""),
        });
        return;
      case "tool/result":
        await this.emitFor(chatId, "tool.end", {
          id: String(data.callId ?? data.id ?? ""),
          tool: String(data.toolName ?? data.name ?? "tool"),
          status: String(data.status ?? "done"),
          output_preview: String(data.output ?? data.result ?? "").slice(0, 200),
        });
        return;
      case "todo/write":
      case "plan/mode": {
        const steps = Array.isArray(data.steps) ? data.steps : Array.isArray(data.todos) ? data.todos : [];
        await this.emitFor(chatId, "plan.updated", {
          steps: (steps as Record<string, unknown>[]).map((s, i) => ({
            id: String(s.id ?? i),
            title: String(s.title ?? s.text ?? ""),
            status: String(s.status ?? "pending"),
          })),
        });
        return;
      }
      case "turn/end": {
        const reason = String(data.reason ?? "completed");
        await this.emitFor(chatId, "turn.ended", {
          reason: reason === "completed" ? "completed" : reason === "aborted" ? "aborted" : "error",
          detail: reason,
        });
        return;
      }
      case "compaction/summary":
        await this.emitFor(chatId, "compaction", {
          before_tokens: data.beforeTokens,
          after_tokens: data.afterTokens,
        });
        return;
      default:
        return;
    }
  }
}

function extractText(data: Record<string, unknown>): string {
  if (typeof data.text === "string") return data.text;
  const content = data.content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "object" && b !== null && (b as { type?: string }).type === "text" ? String((b as { text?: string }).text ?? "") : ""))
      .join("");
  }
  if (typeof content === "string") return content;
  return "";
}

function extractUsage(data: Record<string, unknown>): Record<string, unknown> | null {
  const usage = data.usage as Record<string, unknown> | undefined;
  if (!usage) return null;
  return {
    input_tokens: Number(usage.inputTokens ?? 0),
    output_tokens: Number(usage.outputTokens ?? 0),
    total_tokens: usage.totalTokens,
    reasoning_tokens: usage.reasoningTokens,
  };
}
