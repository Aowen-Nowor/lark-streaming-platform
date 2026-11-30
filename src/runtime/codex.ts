/**
 * Codex runtime — `codex app-server`（JSON-RPC over stdio）。
 *
 * 已核对（2026-12 官方文档）：
 * - 握手 `initialize` → `initialized`；
 * - `thread/start` / `thread/resume` / `turn/start` / `turn/steer` / `turn/interrupt`；
 * - 通知：`thread/started`、`turn/started`、`turn/completed`、`item/started`、
 *   `item/completed`、`item/agentMessage/delta`、`error`；
 * - item 类型含 agent_message / reasoning / command_execution / file_change /
 *   mcp_tool_call / web_search / plan 更新。
 *
 * 未核对：审批与提问的**具体方法名**（官方文档只给了行为描述）。因此这里
 * 不猜方法名：所有 server→client 请求一律按 fail-closed 拒绝（与 Codex 的
 * 默认审批姿态一致），审批卡片的接线点留在 `handleServerRequest`，拿到真实
 * 方法名后补映射即可（docs/design/03-runtimes.md V4）。
 */

import type { Capabilities, InboundEnvelope, OutboundEnvelope } from "../protocol/types.js";
import { spawnJsonRpc, type JsonRpcTransport } from "./jsonrpc.js";
import { BaseRuntime, UnsupportedCapability, type RuntimeContext } from "./types.js";

const CAPS: Capabilities = {
  answerStream: "token",
  reasoning: true,
  toolEvents: true,
  toolArgs: "preview",
  fileChanges: true,
  plan: true,
  subagents: false,
  interaction: { approval: false, question: false, secret: false },
  interrupt: true,
  steer: true,
  usage: true,
  compaction: true,
  attachments: "path",
  resume: true,
};

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  status?: string;
  changes?: { path?: string; kind?: string; additions?: number; deletions?: number }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

export class CodexRuntime extends BaseRuntime {
  readonly name = "codex";
  private rpc: JsonRpcTransport | null = null;
  private readonly threads = new Map<string, string>();
  private readonly turns = new Map<string, string>();
  private readonly itemText = new Map<string, string>();

  constructor(ctx: RuntimeContext, private readonly opts: { cwd?: string; model?: string } = {}) {
    super(ctx);
  }

  capabilities(): Capabilities {
    return CAPS;
  }

  private async ensure(): Promise<JsonRpcTransport> {
    if (this.rpc) return this.rpc;
    const rpc = spawnJsonRpc("codex", ["app-server"], { cwd: this.opts.cwd });
    rpc.onServerRequest(async (method) => {
      // fail-closed：没有真实方法名映射前一律拒绝（见文件头注记）
      this.ctx.log.warn(`[codex] declining server request ${method} (fail-closed)`);
      return { decision: "denied" };
    });
    rpc.onNotification((method, params) => this.onNotification(method, params));
    await rpc.request("initialize", {
      clientInfo: { name: "lark-streaming-platform", title: "Lark Streaming Platform", version: "0.0.1" },
    });
    rpc.notify("initialized", {});
    this.rpc = rpc;
    return rpc;
  }

  async openSession(chatId: string, threadId?: string): Promise<void> {
    const rpc = await this.ensure();
    if (this.threads.has(chatId)) return;
    const res = (threadId
      ? await rpc.request("thread/resume", { threadId })
      : await rpc.request("thread/start", { model: this.opts.model, cwd: this.opts.cwd })) as {
      thread?: { id?: string };
    };
    const id = res.thread?.id;
    if (!id) throw new Error("codex: thread/start returned no thread id");
    this.threads.set(chatId, id);
  }

  async send(input: InboundEnvelope): Promise<void> {
    const rpc = await this.ensure();
    // 只按 chat 建/复用 codex thread：inbound 的 thread_id 是飞书话题 id，
    // 不是 codex 的 thr_*，混用会让 thread/resume 失败。
    await this.openSession(input.chat_id);
    const threadId = this.threads.get(input.chat_id)!;
    const turnId = this.ctx.newTurnId();
    this.turns.set(input.chat_id, turnId);
    await this.ctx.emit(this.frame(input, "turn.start", turnId, {
      ...(input.message_id?.startsWith("om_") ? { reply_to: input.message_id } : {}),
    }));
    await rpc.request("turn/start", {
      threadId,
      input: [{ type: "text", text: input.text ?? "" }],
    });
  }

  override async steer(chatId: string, text: string): Promise<void> {
    const rpc = await this.ensure();
    const threadId = this.threads.get(chatId);
    if (!threadId) throw new UnsupportedCapability("steer without session");
    await rpc.request("turn/steer", { threadId, input: [{ type: "text", text }] });
  }

  override async interrupt(chatId: string): Promise<void> {
    const rpc = await this.ensure();
    const threadId = this.threads.get(chatId);
    if (!threadId) return;
    await rpc.request("turn/interrupt", { threadId });
  }

  async close(): Promise<void> {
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
      frame_id: `cx_${event.replace(/[^a-z]/g, "")}_${Math.random().toString(36).slice(2, 10)}`,
      chat_id: input.chat_id,
      turn_id: turnId,
      thread_id: input.thread_id,
      ts: this.ctx.now(),
      payload,
    };
  }

  private async onNotification(method: string, params: unknown): Promise<void> {
    const p = (params ?? {}) as Record<string, unknown>;
    const threadId = typeof p.threadId === "string" ? p.threadId : "";
    const chatId = [...this.threads].find(([, id]) => id === threadId)?.[0];
    if (!chatId) return;
    const turnId = this.turns.get(chatId) ?? "";
    const emit = (event: OutboundEnvelope["event"], payload: Record<string, unknown>): Promise<void> =>
      this.ctx.emit({
        v: 2,
        event,
        frame_id: `cx_${Math.random().toString(36).slice(2, 12)}`,
        chat_id: chatId,
        turn_id: turnId,
        ts: this.ctx.now(),
        payload,
      });

    if (method === "item/agentMessage/delta") {
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (delta) await emit("answer.delta", { delta });
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = (p.item ?? {}) as CodexItem;
      const id = item.id ?? `item_${Math.random().toString(36).slice(2, 8)}`;
      switch (item.type) {
        case "agent_message":
          if (method === "item/completed" && item.text) {
            const seen = this.itemText.get(id) ?? "";
            if (item.text.length > seen.length) await emit("answer.snapshot", { text: item.text });
            this.itemText.delete(id);
          }
          return;
        case "reasoning":
          if (method === "item/completed" && item.text) await emit("reasoning.delta", { text: item.text });
          else if (method === "item/started") await emit("thinking.round.end", {});
          return;
        case "command_execution":
          if (method === "item/started") await emit("tool.start", { id, tool: "terminal", preview: item.command ?? "" });
          else await emit("tool.end", { id, tool: "terminal", status: item.status ?? "done" });
          return;
        case "file_change":
          if (method === "item/completed" && Array.isArray(item.changes)) {
            for (const c of item.changes) {
              await emit("file.changed", {
                path: c.path ?? "",
                action: c.kind === "add" ? "add" : c.kind === "delete" ? "delete" : "edit",
                additions: c.additions,
                deletions: c.deletions,
              });
            }
          }
          return;
        case "mcp_tool_call":
        case "web_search":
          if (method === "item/started") await emit("tool.start", { id, tool: item.type, preview: "" });
          else await emit("tool.end", { id, tool: item.type, status: item.status ?? "done" });
          return;
        default:
          return;
      }
    }
    if (method === "turn/completed") {
      const turn = (p.turn ?? {}) as { status?: string; usage?: { input_tokens?: number; output_tokens?: number } };
      if (turn.usage) {
        await emit("usage", {
          input_tokens: turn.usage.input_tokens ?? 0,
          output_tokens: turn.usage.output_tokens ?? 0,
        });
      }
      await emit("turn.ended", { reason: turn.status === "completed" ? "completed" : turn.status ?? "error" });
      return;
    }
    if (method === "error") {
      await emit("notice", { level: "error", text: JSON.stringify(params).slice(0, 300) });
    }
  }
}
