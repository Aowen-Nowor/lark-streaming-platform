/**
 * 编排引擎 — 显式回合状态机 + per-chat 串行 + 竞态守卫 + 降级红线
 * （02-engine 全规格的 TypeScript 实装）。
 *
 * 红线：
 * 1. 任何帧必得恰好一个 Ack；卡片 API 失败 → fallback/degraded，接入方走原生
 *    投递——不存在静默失败的帧。
 * 2. 定稿第一步（answer 终值）失败 = 致命；后续装饰步失败只告警（答案已送达，
 *    重发必重复）。
 * 3. 降级是 chat 级：冷却期内零 API，冷却期满下一帧即静默探测。
 */

import { OutboundEvent, type Ack, type Interaction, type OutboundEnvelope } from "../protocol/types.js";
import { consumedAck, degradedAck, fallbackAck, parseOutbound } from "../protocol/validate.js";
import type { FeishuTransport } from "../transport/client.js";
import { isDefinitiveReplyAnchorError, isRateLimitError } from "../transport/errors.js";
import { callWithSeqRecovery } from "../transport/seq.js";
import {
  ANSWER_ELEMENT_ID,
  DEFAULT_THEME,
  renderFullCard,
  renderInitialCard,
  renderInteractionPending,
  renderInteractionSettled,
  renderSealedCard,
  renderDeliverCard,
  sanitizeMarkdown,
  trimToBudget,
  withAnswer,
  withFooter,
  withRows,
  type InteractionState,
  type PanelRow,
  type RenderState,
  type Theme,
} from "../render/index.js";
import { decide, Action } from "./guards.js";
import { normalizeSettings, type EngineSettings } from "./settings.js";
import {
  ChatHealth,
  TurnPhase,
  newChatBox,
  newTurn,
  panelTitleFor,
  type ChatBox,
  type TurnState,
} from "./state.js";

export interface LifecycleEvent {
  type: "card_sealed_fallback" | "chat_degraded" | "chat_recovered" | "shutdown" | "internal_error";
  chatId?: string;
  turnId?: string;
  detail?: string;
  code?: number;
}

export interface EngineOptions {
  theme?: Theme;
  settings?: Partial<EngineSettings>;
  clock?: () => number;
  onLifecycle?: (ev: LifecycleEvent) => void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

const TERMINAL_TURN_PAYLOAD_KEYS = ["reason", "detail"] as const;

export class StreamingEngine {
  private readonly transport: FeishuTransport;
  private readonly theme: Theme;
  readonly settings: EngineSettings;
  private readonly clock: () => number;
  private readonly onLifecycle?: (ev: LifecycleEvent) => void;
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private readonly chats = new Map<string, ChatBox>();
  /** requestId → 挂起交互的定位（路由用，不是状态事实源） */
  private readonly interactions = new Map<string, { chatId: string; turnId: string; interaction: Interaction }>();
  private closed = false;
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(transport: FeishuTransport, opts: EngineOptions = {}) {
    this.transport = transport;
    this.theme = opts.theme ?? DEFAULT_THEME;
    this.settings = normalizeSettings(opts.settings);
    this.clock = opts.clock ?? (() => Date.now() / 1000);
    this.onLifecycle = opts.onLifecycle;
    this.log = opts.logger ?? console;
  }

  // ── 公开面 ──────────────────────────────────────────────────────────────

  async submit(raw: unknown): Promise<Ack> {
    const parsed = parseOutbound(raw);
    if (!parsed.ok) return fallbackAck(parsed.frameId, parsed.detail);
    const ev = parsed.value;
    const box = this.box(ev.chat_id);
    if (this.closed) return fallbackAck(ev.frame_id, "engine_shutdown");

    const now = this.clock();
    if (box.health === ChatHealth.DEGRADED) {
      if (now < box.degradedUntil) return degradedAck(ev.frame_id);
      box.health = ChatHealth.RECOVERING;
    }
    if (box.queueDepth >= this.settings.pendingMax) {
      return fallbackAck(ev.frame_id, "queue_full:native_delivery");
    }
    return this.serial(box, async () => {
      try {
        return await this.dispatch(box, ev);
      } catch (err) {
        this.emit({
          type: "internal_error",
          chatId: box.chatId,
          turnId: ev.turn_id,
          detail: err instanceof Error ? err.name : "unknown",
        });
        return fallbackAck(ev.frame_id, `internal_error:${err instanceof Error ? err.name : "unknown"}`);
      }
    });
  }

  snapshotHealth(verbose = false): Record<string, unknown> {
    const now = this.clock();
    const chats: Record<string, unknown> = {};
    for (const [chatId, box] of this.chats) {
      chats[chatId] = {
        turn_phase: box.turn?.phase ?? "idle",
        chat_health: box.health,
        active_card_age_sec: box.turn ? Number((now - box.turn.createdAt).toFixed(3)) : null,
        queue_depth: box.queueDepth,
        degrade_count: box.degradeCount,
        last_error: box.lastError,
        answer_bytes: Buffer.byteLength(box.turn?.render.answer ?? "", "utf8"),
        panel_rows: box.turn?.render.panelRows.length ?? 0,
        sealed_pending_gc: box.sealed.length,
      };
    }
    const health: Record<string, unknown> = {
      chats_total: Object.keys(chats).length,
      active_cards: Object.values(chats).filter((c) => {
        const phase = (c as { turn_phase: string }).turn_phase;
        return phase !== "idle" && phase !== "sealed";
      }).length,
      degraded_chats: Object.values(chats).filter((c) => (c as { chat_health: string }).chat_health !== ChatHealth.OK)
        .length,
    };
    if (verbose) health.chats = chats;
    return health;
  }

  /** 交互路由：requestId → (chatId, turnId, interaction)；仅 PAUSED 命中 */
  resolveInteraction(requestId: string): { chatId: string; turnId: string; interaction: Interaction } | null {
    const entry = this.interactions.get(requestId);
    if (!entry) return null;
    const box = this.chats.get(entry.chatId);
    const turn = box?.turn;
    if (!turn || turn.phase !== TurnPhase.PAUSED || turn.interaction?.id !== requestId) return null;
    return entry;
  }

  /** 过期交互收口（重投回调 / 已答后再点）：一次性写 expired 卡 */
  async expireInteraction(requestId: string): Promise<boolean> {
    const entry = this.interactions.get(requestId);
    if (!entry) return false;
    this.interactions.delete(requestId);
    const box = this.chats.get(entry.chatId);
    const turn = box?.turn;
    try {
      if (turn?.cardId && turn.interaction?.id === requestId) {
        await this.transport.cardkitUpdate(
          turn.interactionMessageId || turn.cardId,
          renderInteractionSettled(turn.interaction ?? null, "expired", this.theme),
          ++turn.seq,
        );
        turn.interaction = undefined;
      }
      return true;
    } catch {
      return false;
    }
  }

  async runGc(): Promise<void> {
    const now = this.clock();
    for (const [chatId, box] of [...this.chats]) {
      // SEALED 冷却回收
      box.sealed = box.sealed.filter((s) => {
        if (now - s.sealedAt < this.settings.gcCooldownSec) return true;
        if (s.interaction) this.interactions.delete(s.interaction.id);
        return false;
      });
      const turn = box.turn;
      if (turn && turn.phase !== TurnPhase.SEALED) {
        if (now - turn.createdAt >= this.settings.cardTtlSec && now - turn.lastActivity >= this.settings.cardTtlSec) {
          // TTL 收口也要走 chat 串行链：不能与在途事件竞争同一张卡
          await this.serial(box, () => this.seal(box, turn, "ttl").then(() => undefined));
          continue;
        }
      }
      if (!box.turn && box.sealed.length === 0 && box.queueDepth === 0 && box.health === ChatHealth.OK) {
        this.clearTimers(box);
        this.chats.delete(chatId);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    for (const box of this.chats.values()) {
      box.closing = true;
      this.clearTimers(box);
      const turn = box.turn;
      if (turn && turn.phase !== TurnPhase.SEALED) {
        try {
          await this.seal(box, turn, "shutdown");
        } catch {
          this.log.warn(`[engine] shutdown seal skipped chat=${box.chatId}`);
        }
      }
    }
    this.emit({ type: "shutdown", detail: "seal_all_on_shutdown" });
    this.chats.clear();
    this.interactions.clear();
  }

  // ── 串行化（chat 内严格串行，跨 chat 并行）───────────────────────────────

  private box(chatId: string): ChatBox {
    let box = this.chats.get(chatId);
    if (!box) {
      box = newChatBox(chatId);
      this.chats.set(chatId, box);
      this.ensureSweeper();
    }
    return box;
  }

  private serial<T>(box: ChatBox, fn: () => Promise<T>): Promise<T> {
    box.queueDepth += 1;
    const run = box.chain.then(fn, fn);
    box.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      box.queueDepth = Math.max(0, box.queueDepth - 1);
    });
  }

  private ensureSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      void this.runGc().catch(() => undefined);
    }, this.settings.gcSweepSec * 1000);
    this.sweeper.unref?.();
  }

  // ── 裁决分派 ────────────────────────────────────────────────────────────

  private async dispatch(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const d = decide(box, ev, this.settings);
    if (d.action === Action.FALLBACK) {
      this.log.warn(`[guard] fallback chat=${box.chatId} owner=${d.owner} detail=${d.detail ?? ""}`);
      return fallbackAck(ev.frame_id, d.detail ?? "no_active_card");
    }
    if (d.action === Action.IGNORE) return consumedAck(ev.frame_id, d.detail);

    switch (d.action) {
      case Action.DELIVER:
        return this.deliver(box, ev);
      case Action.CREATE_TURN:
        return this.createTurn(box, ev);
      case Action.SEAL_AND_CREATE: {
        if (box.turn) await this.seal(box, box.turn, "superseded");
        return this.createTurn(box, ev);
      }
      case Action.SEAL_ABORT:
        if (box.turn) {
          box.turn.aborted = true;
          box.turn.abortReason = String(ev.payload.reason ?? "");
          await this.seal(box, box.turn, "abort", true);
        }
        return consumedAck(ev.frame_id);
      case Action.BUFFER_PENDING:
      case Action.BUFFER_RESUME: {
        if (box.turn) {
          this.applyToRender(box.turn, ev);
          box.turn.lastActivity = this.clock();
        }
        return consumedAck(ev.frame_id, d.action === Action.BUFFER_RESUME ? "buffered_paused" : "buffered");
      }
      case Action.STREAM_ANSWER:
        return this.streamAnswer(box, ev);
      case Action.ANSWER_FINAL_NOW:
        return this.finalize(box, ev, false);
      case Action.ANSWER_FINAL_WINDOW:
        return this.finalize(box, ev, true);
      case Action.PANEL_EVENT:
        return this.panelEvent(box, ev);
      case Action.PAUSE_INTERACTION:
        return this.requestInteraction(box, ev);
      case Action.RESUME_INTERACTION:
        return this.resolveInteractionTurn(box, ev);
      default:
        return fallbackAck(ev.frame_id, "unrouted_decision");
    }
  }

  // ── 回合建立 ────────────────────────────────────────────────────────────

  private async createTurn(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const now = this.clock();
    const turn = newTurn(box.chatId, ev.turn_id ?? "", now);
    turn.replyTo = typeof ev.payload.reply_to === "string" && ev.payload.reply_to.startsWith("om_") ? ev.payload.reply_to : "";
    turn.title = typeof ev.payload.title === "string" ? ev.payload.title : "";
    turn.threadId = ev.thread_id;
    box.turn = turn;

    try {
      turn.cardId = await this.transport.cardkitCreate(renderInitialCard(this.theme));
    } catch (err) {
      this.degrade(box, "create", err);
      this.sealWithoutCard(box, turn, now, true);
      return fallbackAck(ev.frame_id, `create_failed:${this.codeOf(err)}`);
    }

    try {
      if (turn.replyTo) {
        try {
          turn.messageId = await this.transport.replyCardById(turn.replyTo, turn.cardId);
        } catch (err) {
          if (!isDefinitiveReplyAnchorError(err)) throw err;
          this.log.warn(`[engine] reply anchor dead chat=${box.chatId} — direct send (Q10)`);
          turn.messageId = await this.transport.sendCardByIdToChat(box.chatId, turn.cardId);
        }
      } else {
        turn.messageId = await this.transport.sendCardByIdToChat(box.chatId, turn.cardId);
      }
    } catch (err) {
      this.degrade(box, "create:send", err);
      this.sealWithoutCard(box, turn, now, true);
      return fallbackAck(ev.frame_id, `send_failed:${this.codeOf(err)}`);
    }

    turn.phase = TurnPhase.STREAMING;
    this.noteSuccess(box);
    this.armTimer(box, "watchdog", this.settings.watchdogIdleSec);
    this.log.info(`[engine] card created chat=${box.chatId} turn=${turn.turnId} card=${turn.cardId.slice(0, 12)}`);
    return consumedAck(ev.frame_id, undefined, turn.messageId);
  }

  private sealWithoutCard(box: ChatBox, turn: TurnState, now: number, failed: boolean): void {
    turn.phase = TurnPhase.SEALED;
    turn.sealedAt = now;
    turn.sealFailed = failed;
    box.sealed.push(turn);
    box.turn = null;
  }

  // ── 回答流 ──────────────────────────────────────────────────────────────

  private async streamAnswer(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const turn = box.turn;
    if (!turn) return fallbackAck(ev.frame_id, "no_active_card");
    const before = turn.render.answer;
    this.applyToRender(turn, ev);
    turn.lastActivity = this.clock();
    if (turn.render.answer === before) return consumedAck(ev.frame_id); // 等值跳过
    try {
      await this.streamNow(turn, "stream:answer");
    } catch (err) {
      this.degrade(box, "stream:answer", err);
      return fallbackAck(ev.frame_id, `stream_failed:${this.codeOf(err)}`);
    }
    return consumedAck(ev.frame_id);
  }

  private applyToRender(turn: TurnState, ev: OutboundEnvelope): void {
    const payload = ev.payload;
    switch (ev.event) {
      case OutboundEvent.ANSWER_SNAPSHOT: {
        const text = typeof payload.text === "string" ? payload.text : "";
        turn.render = withAnswer(turn.render, text);
        return;
      }
      case OutboundEvent.ANSWER_DELTA: {
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        if (delta) turn.render = withAnswer(turn.render, turn.render.answer + delta);
        return;
      }
      default:
        this.applyPanelMutation(turn, ev);
    }
  }

  private async streamNow(turn: TurnState, what: string): Promise<void> {
    const text = turn.render.answer;
    if (!text.trim()) return; // 99992402 空守卫
    await this.renewIfDue(turn);
    turn.seq += 1;
    turn.lastActivity = this.clock();
    await callWithSeqRecovery(
      { get seq() { return turn.seq; }, set seq(v: number) { turn.seq = v; }, streamSessionAt: turn.streamSessionAt },
      (seq) => this.transport.cardkitStreamElement(turn.cardId, ANSWER_ELEMENT_ID, text, seq),
      { what, reopen: (seq) => this.reopen(turn, seq), clock: this.clock },
    );
  }

  private async reopen(turn: TurnState, seq: number, card?: Record<string, unknown>): Promise<void> {
    const body = card ?? renderFullCard(this.panelState(turn), this.theme);
    await this.transport.cardkitReopenStreaming(turn.cardId, body, seq);
  }

  private async renewIfDue(turn: TurnState): Promise<void> {
    if (turn.phase !== TurnPhase.STREAMING || !turn.cardId) return;
    const age = this.clock() - turn.streamSessionAt;
    if (age < this.settings.sessionRenewAgeSec) return;
    turn.seq += 1;
    try {
      await this.reopen(turn, turn.seq);
      turn.streamSessionAt = this.clock();
    } catch {
      // 续期失败不阻断主链：下一次 stream 的 200850 自愈会兜住
    }
  }

  // ── 面板 ────────────────────────────────────────────────────────────────

  private panelState(turn: TurnState): RenderState {
    return { ...turn.render, panelTitle: panelTitleFor(turn, this.clock(), this.theme.panelTitleDefault) };
  }

  /** 面板事件 → 行变更；返回是否结构性新增（新增即时可见，改写走合并窗口） */
  private applyPanelMutation(turn: TurnState, ev: OutboundEnvelope): boolean {
    const rows = [...turn.render.panelRows];
    const p = ev.payload;
    const str = (k: string): string => (typeof p[k] === "string" ? (p[k] as string) : "");
    const num = (k: string): number | undefined => (typeof p[k] === "number" ? (p[k] as number) : undefined);
    let structural = false;

    switch (ev.event) {
      case OutboundEvent.TOOL_START:
      case OutboundEvent.TOOL_UPDATED: {
        const key = str("id") || str("tool");
        const idx = rows.findIndex((r) => r.kind === "tool" && (r.id ?? r.toolName) === key);
        const row: PanelRow = {
          kind: "tool",
          id: key,
          toolName: str("tool"),
          toolDetail: str("preview"),
          pending: ev.event === OutboundEvent.TOOL_START,
        };
        if (idx >= 0) rows[idx] = { ...rows[idx], ...row, pending: rows[idx]!.pending };
        else {
          rows.push(row);
          structural = true;
        }
        break;
      }
      case OutboundEvent.TOOL_END: {
        const key = str("id") || str("tool");
        const idx = rows.findIndex((r) => r.kind === "tool" && (r.id ?? r.toolName) === key && r.pending);
        const durationMs = num("duration_ms");
        const detail = str("output_preview");
        if (idx >= 0) {
          rows[idx] = { ...rows[idx]!, pending: false, durationMs: durationMs ?? rows[idx]!.durationMs, toolDetail: detail || rows[idx]!.toolDetail };
        } else {
          rows.push({ kind: "tool", id: key, toolName: str("tool"), toolDetail: detail, pending: false, durationMs });
          structural = true;
        }
        break;
      }
      case OutboundEvent.REASONING_DELTA:
      case OutboundEvent.THINKING_DELTA: {
        const round = turn.lastRoundClosed + 1;
        const text = str("text");
        const idx = rows.findIndex(
          (r) => r.kind === "thinking" && (r.roundIndex ?? 0) === round && !r.roundFinalized,
        );
        if (idx >= 0) rows[idx] = { ...rows[idx]!, text: (rows[idx]!.text ?? "") + text };
        else if (text) {
          rows.push({ kind: "thinking", text, roundIndex: round });
          structural = true;
        }
        break;
      }
      case OutboundEvent.REASONING_END:
      case OutboundEvent.THINKING_ROUND_END: {
        const round = num("round") ?? turn.lastRoundClosed + 1;
        const elapsed = num("duration_ms");
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]!;
          if (r.kind === "thinking" && (r.roundIndex ?? 0) === round && !r.roundFinalized) {
            rows[i] = { ...r, roundFinalized: true, roundElapsedMs: elapsed ?? r.roundElapsedMs };
          }
        }
        turn.lastRoundClosed = Math.max(turn.lastRoundClosed, round);
        break;
      }
      case OutboundEvent.INTERIM:
        rows.push({ kind: "interim", text: str("text") });
        structural = true;
        break;
      case OutboundEvent.NOTICE: {
        const level = str("level");
        rows.push({ kind: "notice", text: str("text"), level: level === "warn" || level === "error" ? level : "info" });
        structural = true;
        break;
      }
      case OutboundEvent.FILE_CHANGED: {
        const action = str("action");
        rows.push({
          kind: "file",
          filePath: str("path"),
          fileAction: action === "add" || action === "delete" ? action : "edit",
          additions: num("additions"),
          deletions: num("deletions"),
        });
        structural = true;
        break;
      }
      case OutboundEvent.PLAN_UPDATED: {
        const steps = Array.isArray(p.steps) ? (p.steps as { id: string; title: string; status: string }[]) : [];
        const idx = rows.findIndex((r) => r.kind === "plan");
        const row: PanelRow = { kind: "plan", planSteps: steps, id: "plan" };
        if (idx >= 0) rows[idx] = { ...rows[idx]!, ...row };
        else {
          rows.push(row);
          structural = true;
        }
        break;
      }
      case OutboundEvent.SUBAGENT_STARTED:
      case OutboundEvent.SUBAGENT_FINISHED: {
        const key = str("id") || str("role") || "subagent";
        const idx = rows.findIndex((r) => r.kind === "subagent" && r.id === key);
        const row: PanelRow = {
          kind: "subagent",
          id: key,
          text: str("goal") || str("role") || key,
          subagentStatus: ev.event === OutboundEvent.SUBAGENT_FINISHED ? str("status") || "done" : str("status") || "running",
        };
        if (idx >= 0) rows[idx] = { ...rows[idx]!, ...row };
        else {
          rows.push(row);
          structural = true;
        }
        break;
      }
      case OutboundEvent.ARTIFACT: {
        rows.push({ kind: "notice", text: `artifact: ${str("name") || str("ref")}`, level: "info" });
        structural = true;
        break;
      }
      case OutboundEvent.USAGE: {
        const input = num("input_tokens") ?? 0;
        const output = num("output_tokens") ?? 0;
        turn.render = withFooter(turn.render, {
          ...(turn.render.footer ?? {}),
          usage: { inputTokens: input, outputTokens: output, totalTokens: num("total_tokens"), reasoningTokens: num("reasoning_tokens") },
        });
        break;
      }
      case OutboundEvent.COMPACTION: {
        rows.push({ kind: "notice", text: "context compacted", level: "info" });
        structural = true;
        break;
      }
      default:
        break;
    }
    turn.render = withRows(turn.render, rows);
    return structural;
  }

  private async panelEvent(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const turn = box.turn;
    if (!turn) return fallbackAck(ev.frame_id, "no_active_card");
    const structural = this.applyPanelMutation(turn, ev);
    turn.lastActivity = this.clock();
    if (structural) {
      this.cancelTimer(box, "flush");
      turn.panelDirty = true;
      try {
        await this.flushPanel(turn);
      } catch (err) {
        this.degrade(box, "panel:flush", err);
        return fallbackAck(ev.frame_id, `panel_flush_failed:${this.codeOf(err)}`);
      }
    } else {
      turn.panelDirty = true;
      this.armTimer(box, "flush", this.settings.panelFlushSec);
    }
    return consumedAck(ev.frame_id);
  }

  private async flushPanel(turn: TurnState): Promise<void> {
    if (turn.phase !== TurnPhase.STREAMING || !turn.cardId || !turn.panelDirty) return;
    turn.panelDirty = false;
    const state = this.panelState(turn);
    turn.render = state;
    const trimmed = trimToBudget(state, this.theme);
    if (trimmed.report.answerTruncated || trimmed.report.trimmedInterim || trimmed.report.trimmedThinkingRounds) {
      this.log.info(
        `[engine] panel trimmed chat=${turn.chatId} interim=${trimmed.report.trimmedInterim} ` +
          `rounds=${trimmed.report.trimmedThinkingRounds} answer=${trimmed.report.answerTruncated}`,
      );
    }
    const card = renderFullCard(trimmed.state, this.theme);
    await this.renewIfDue(turn);
    turn.seq += 1;
    await callWithSeqRecovery(
      { get seq() { return turn.seq; }, set seq(v: number) { turn.seq = v; }, streamSessionAt: turn.streamSessionAt },
      (seq) => this.transport.cardkitUpdate(turn.cardId, card, seq),
      { what: "panel:flush", reopen: (seq) => this.reopen(turn, seq, card), clock: this.clock },
    );
  }

  // ── 定稿 ────────────────────────────────────────────────────────────────

  private async finalize(box: ChatBox, ev: OutboundEnvelope, window: boolean): Promise<Ack> {
    const turn = box.turn;
    if (!turn) return fallbackAck(ev.frame_id, "no_active_card");
    const now = this.clock();
    if (typeof ev.payload.text === "string") turn.render = withAnswer(turn.render, ev.payload.text);
    turn.render = withFooter(turn.render, {
      ...(turn.render.footer ?? {}),
      durationMs: now * 1000 - turn.turnStartedAt * 1000,
      model: typeof ev.payload.model === "string" ? ev.payload.model : turn.render.footer?.model,
    });
    turn.phase = TurnPhase.SEALING;
    turn.lastActivity = now;
    if (window) {
      turn.pausePending = true;
      this.armTimer(box, "pause", this.settings.clarifyWindowSec);
      return consumedAck(ev.frame_id, "seal_window_open");
    }
    await this.seal(box, turn, "final");
    return consumedAck(ev.frame_id);
  }

  private async seal(box: ChatBox, turn: TurnState, reason: string, abort = false): Promise<void> {
    if (turn.phase === TurnPhase.SEALED) return;
    turn.pausePending = false;
    this.cancelTimer(box, "pause");
    this.cancelTimer(box, "flush");
    turn.phase = TurnPhase.SEALING;
    if (abort) turn.aborted = true;
    const footer = { ...(turn.render.footer ?? {}), isAborted: turn.aborted, abortReason: turn.abortReason };
    turn.render = withFooter(turn.render, footer);

    // 第一步（致命）：answer 终值
    if (turn.render.answer.trim()) {
      turn.seq += 1;
      try {
        await callWithSeqRecovery(
          { get seq() { return turn.seq; }, set seq(v: number) { turn.seq = v; }, streamSessionAt: turn.streamSessionAt },
          (seq) => this.transport.cardkitStreamElement(turn.cardId, ANSWER_ELEMENT_ID, turn.render.answer, seq),
          { what: `finalize:answer[${reason}]`, reopen: (seq) => this.reopen(turn, seq), clock: this.clock },
        );
      } catch (err) {
        this.degrade(box, `seal:${reason}`, err);
        this.finishSeal(box, turn, this.clock(), true);
        return;
      }
    }
    this.noteSuccess(box);
    // 第二步（装饰性）：关流式 + 页脚 + 面板收口
    try {
      turn.seq += 1;
      await this.transport.cardkitCloseStreaming(turn.cardId, renderSealedCard(this.panelState(turn), this.theme), turn.seq);
    } catch {
      this.log.warn(`[engine] seal full-update skipped (non-fatal) card=${turn.cardId.slice(0, 12)}`);
    }
    this.finishSeal(box, turn, this.clock(), false);
    if (turn.interaction) this.interactions.delete(turn.interaction.id);
    this.log.info(`[engine] card sealed chat=${box.chatId} turn=${turn.turnId} reason=${reason}`);
  }

  private finishSeal(box: ChatBox, turn: TurnState, now: number, failed: boolean): void {
    turn.phase = TurnPhase.SEALED;
    turn.sealedAt = now;
    turn.sealFailed = failed;
    box.sealed.push(turn);
    box.turn = null;
  }

  // ── 交互（澄清 / 审批）────────────────────────────────────────────────────

  private async requestInteraction(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const turn = box.turn;
    if (!turn) return fallbackAck(ev.frame_id, "no_active_card");
    const interaction = ev.payload.interaction as Interaction | undefined;
    if (!interaction?.id) return fallbackAck(ev.frame_id, "interaction_invalid");

    if (interaction.kind === "secret") {
      // 口令类永不落卡（卡片会留在群聊历史与搜索索引里）
      return fallbackAck(ev.frame_id, "secret_requires_private_flow");
    }

    turn.interaction = interaction;
    turn.pausePending = false;
    this.cancelTimer(box, "pause");
    turn.pausedAt = this.clock();
    turn.phase = TurnPhase.PAUSED;
    this.addPauseRow(turn);

    const card = renderInteractionPending(interaction, this.theme);
    try {
      turn.interactionMessageId = await this.transport.deliverCard(box.chatId, card);
    } catch (err) {
      this.degrade(box, "interaction:card", err);
      turn.phase = TurnPhase.STREAMING;
      turn.interaction = undefined;
      this.removePauseRow(turn);
      return fallbackAck(ev.frame_id, `interaction_card_failed:${this.codeOf(err)}`);
    }
    this.interactions.set(interaction.id, { chatId: box.chatId, turnId: turn.turnId, interaction });
    this.noteSuccess(box);
    turn.panelDirty = true;
    return consumedAck(ev.frame_id);
  }

  private async resolveInteractionTurn(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const turn = box.turn;
    if (!turn) return fallbackAck(ev.frame_id, "no_active_card");
    const requestId = typeof ev.payload.request_id === "string" ? ev.payload.request_id : "";
    const choice = typeof ev.payload.choice === "string" ? ev.payload.choice : "";
    const state: InteractionState = choice === "deny" ? "denied" : "confirmed";
    const interaction = turn.interaction ?? null;
    const text = typeof ev.payload.text === "string" ? ev.payload.text : "";
    turn.phase = TurnPhase.STREAMING;
    this.removePauseRow(turn);

    try {
      if (turn.render.answer.trim()) await this.streamNow(turn, "resume:answer");
      turn.panelDirty = true;
      await this.flushPanel(turn);
    } catch (err) {
      this.degrade(box, "interaction:resume", err);
      // 回滚暂停：瞬时失败不得把可交互卡打成死路（interaction 保留 → 可重试）
      turn.phase = TurnPhase.PAUSED;
      turn.pausedAt = this.clock();
      this.addPauseRow(turn);
      return fallbackAck(ev.frame_id, `resume_failed:${this.codeOf(err)}`);
    }

    // 续流已成功才收口交互卡：先前的顺序会在续流失败时把卡谎报成
    // Confirmed，且清掉 turn.interaction 让澄清无从重试。收口仍是装饰性的。
    try {
      const card = renderInteractionSettled(interaction, state, this.theme, text);
      await this.transport.cardkitUpdate(
        turn.interactionMessageId || turn.cardId,
        card,
        ++turn.seq,
      );
    } catch {
      // 装饰性：卡美化失败不触发重发
    }
    this.interactions.delete(requestId);
    turn.interaction = undefined;
    return consumedAck(ev.frame_id);
  }

  private addPauseRow(turn: TurnState): void {
    turn.pauseRowPresent = true;
    const rows = [...turn.render.panelRows];
    if (rows.some((r) => r.kind === "notice" && r.text === this.theme.text["clarify_wait"]?.[0])) return;
    rows.push({ kind: "notice", text: this.theme.text["clarify_wait"]?.[0] ?? "waiting", level: "info" });
    turn.render = withRows(turn.render, rows);
  }

  private removePauseRow(turn: TurnState): void {
    if (!turn.pauseRowPresent) return;
    const wait = this.theme.text["clarify_wait"]?.[0];
    turn.render = withRows(
      turn.render,
      turn.render.panelRows.filter((r) => !(r.kind === "notice" && r.text === wait)),
    );
    turn.pauseRowPresent = false;
  }

  // ── 回合外投递 ──────────────────────────────────────────────────────────

  private async deliver(box: ChatBox, ev: OutboundEnvelope): Promise<Ack> {
    const text = typeof ev.payload.text === "string" ? sanitizeMarkdown(ev.payload.text) : "";
    const card = renderDeliverCard(text, this.theme, {
      title: typeof ev.payload.title === "string" ? ev.payload.title : undefined,
      jobId:
        typeof ev.payload.footer === "object" && ev.payload.footer !== null
          ? String((ev.payload.footer as { job_id?: string }).job_id ?? "")
          : undefined,
    });
    try {
      const messageId = await this.transport.deliverCard(box.chatId, card);
      this.noteSuccess(box);
      return consumedAck(ev.frame_id, undefined, messageId);
    } catch (err) {
      this.degrade(box, "deliver", err);
      return fallbackAck(ev.frame_id, `deliver_failed:${this.codeOf(err)}`);
    }
  }

  // ── 降级与计时 ──────────────────────────────────────────────────────────

  private degrade(box: ChatBox, where: string, err: unknown): void {
    const code = this.codeOf(err);
    const cooldown = isRateLimitError(err)
      ? this.settings.degradeCooldownRateLimitSec
      : this.settings.degradeCooldownOtherSec;
    box.health = ChatHealth.DEGRADED;
    box.degradedUntil = this.clock() + cooldown;
    box.degradeCount += 1;
    box.lastError = `${where}:code=${code}`;
    this.emit({ type: "chat_degraded", chatId: box.chatId, turnId: box.turn?.turnId, detail: `${where} code=${code}`, code });
    this.log.warn(`[engine] degraded chat=${box.chatId} at ${where} code=${code} cooldown=${cooldown}s`);
  }

  private noteSuccess(box: ChatBox): void {
    if (box.health === ChatHealth.OK) return;
    box.health = ChatHealth.OK;
    box.degradedUntil = 0;
    this.emit({ type: "chat_recovered", chatId: box.chatId, turnId: box.turn?.turnId });
  }

  private codeOf(err: unknown): number {
    if (typeof err !== "object" || err === null) return 0;
    const code = (err as Record<string, unknown>).code;
    return typeof code === "number" ? code : 0;
  }

  private armTimer(box: ChatBox, key: string, delaySec: number): void {
    this.cancelTimer(box, key);
    if (box.closing || delaySec <= 0) return;
    const handle = setTimeout(() => {
      box.timers.delete(key);
      void this.onTimer(box, key).catch(() => undefined);
    }, delaySec * 1000);
    handle.unref?.();
    box.timers.set(key, handle);
  }

  private cancelTimer(box: ChatBox, key: string): void {
    const handle = box.timers.get(key);
    if (handle) clearTimeout(handle);
    box.timers.delete(key);
  }

  private clearTimers(box: ChatBox): void {
    for (const key of [...box.timers.keys()]) this.cancelTimer(box, key);
  }

  private async onTimer(box: ChatBox, key: string): Promise<void> {
    if (box.closing) return;
    const turn = box.turn;
    const now = this.clock();
    if (key === "watchdog") {
      if (!turn || turn.phase === TurnPhase.SEALED) return;
      if (turn.phase === TurnPhase.PAUSED) {
        if (now - turn.pausedAt >= this.settings.watchdogIdleSec) {
          await this.serial(box, () => this.seal(box, turn, "pause_expired").then(() => undefined));
        } else this.armTimer(box, "watchdog", this.settings.watchdogIdleSec);
        return;
      }
      if (turn.pausePending) {
        this.armTimer(box, "watchdog", this.settings.watchdogIdleSec);
        return;
      }
      if (now - turn.lastActivity >= this.settings.watchdogIdleSec) {
        await this.serial(box, () => this.seal(box, turn, "watchdog_idle").then(() => undefined));
      } else this.armTimer(box, "watchdog", this.settings.watchdogIdleSec);
      return;
    }
    if (key === "pause") {
      if (!turn || !turn.pausePending || turn.phase !== TurnPhase.SEALING) return;
      await this.serial(box, () => this.seal(box, turn, "pause_expire").then(() => undefined));
      return;
    }
    if (key === "flush") {
      if (!turn || turn.phase !== TurnPhase.STREAMING || !turn.panelDirty) return;
      await this.serial(box, async () => {
        try {
          await this.flushPanel(turn);
        } catch (err) {
          this.degrade(box, "panel:flush", err);
        }
      });
    }
  }

  private emit(ev: LifecycleEvent): void {
    try {
      this.onLifecycle?.(ev);
    } catch {
      // 观测面故障不击穿主链
    }
  }
}

export { TERMINAL_TURN_PAYLOAD_KEYS };
