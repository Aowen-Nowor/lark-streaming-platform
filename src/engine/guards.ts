/**
 * 竞态守卫 — 事件裁决表（02-engine §5）。
 *
 * 纯函数：输入 chat 盒快照 + 事件 + 设置，输出 Decision（动作 + 所有者名）。
 * 每个转移恰好一个所有者；`GUARD_OWNERS` 是冻结的转移→所有者映射，
 * 守卫的名字同时是结构化日志与排障键。
 */

import { OutboundEvent, TURN_SCOPED, type OutboundEnvelope } from "../protocol/types.js";
import type { ChatBox, TurnState } from "./state.js";
import { TurnPhase } from "./state.js";
import type { EngineSettings } from "./settings.js";

export const Action = {
  CREATE_TURN: "create_turn",
  SEAL_AND_CREATE: "seal_and_create",
  SEAL_ABORT: "seal_abort",
  BUFFER_PENDING: "buffer_pending",
  BUFFER_RESUME: "buffer_resume",
  STREAM_ANSWER: "stream_answer",
  ANSWER_FINAL_NOW: "answer_final_now",
  ANSWER_FINAL_WINDOW: "answer_final_window",
  PANEL_EVENT: "panel_event",
  PAUSE_INTERACTION: "pause_interaction",
  RESUME_INTERACTION: "resume_interaction",
  DELIVER: "deliver",
  IGNORE: "ignore",
  FALLBACK: "fallback",
} as const;
export type Action = (typeof Action)[keyof typeof Action];

export interface Decision {
  action: Action;
  owner: string;
  detail?: string;
}

const PANEL_EVENTS: ReadonlySet<string> = new Set([
  OutboundEvent.REASONING_DELTA,
  OutboundEvent.REASONING_END,
  OutboundEvent.TOOL_START,
  OutboundEvent.TOOL_UPDATED,
  OutboundEvent.TOOL_END,
  OutboundEvent.THINKING_DELTA,
  OutboundEvent.THINKING_ROUND_END,
  OutboundEvent.INTERIM,
  OutboundEvent.NOTICE,
  OutboundEvent.FILE_CHANGED,
  OutboundEvent.PLAN_UPDATED,
  OutboundEvent.SUBAGENT_STARTED,
  OutboundEvent.SUBAGENT_FINISHED,
  OutboundEvent.USAGE,
  OutboundEvent.COMPACTION,
  OutboundEvent.ARTIFACT,
]);

const ANSWER_EVENTS: ReadonlySet<string> = new Set([
  OutboundEvent.ANSWER_DELTA,
  OutboundEvent.ANSWER_SNAPSHOT,
  OutboundEvent.ANSWER_FINAL,
]);

export function decide(box: ChatBox, ev: OutboundEnvelope, settings: EngineSettings): Decision {
  const name = ev.event;

  // 回合外投递：完全旁路
  if (name === OutboundEvent.DELIVER) return { action: Action.DELIVER, owner: "deliver_bypass" };

  const turn: TurnState | null = box.turn;

  if (name === OutboundEvent.TURN_ABORT && ev.turn_id && box.sealed.some((t) => t.turnId === ev.turn_id)) {
    return { action: Action.IGNORE, owner: "turn_abort_idempotent" };
  }

  // 跨回合帧：已有活跃卡但帧属于别的回合 → 一律 fallback（永不误入新卡）
  if (
    turn &&
    TURN_SCOPED.has(name) &&
    name !== OutboundEvent.TURN_START &&
    ev.turn_id &&
    ev.turn_id !== turn.turnId
  ) {
    return { action: Action.FALLBACK, owner: "stale_turn_frame", detail: "no_active_card" };
  }

  if (name === OutboundEvent.TURN_START) {
    if (!turn) return { action: Action.CREATE_TURN, owner: "turn_start_fresh" };
    if (turn.turnId === ev.turn_id) return { action: Action.IGNORE, owner: "turn_start_idempotent" };
    return { action: Action.SEAL_AND_CREATE, owner: "turn_start_supersede" };
  }

  if (name === OutboundEvent.TURN_ABORT) {
    if (!turn || turn.phase === TurnPhase.SEALED) {
      return { action: Action.FALLBACK, owner: "turn_abort_no_active_turn", detail: "no_active_card" };
    }
    return { action: Action.SEAL_ABORT, owner: "turn_abort" };
  }

  if (name === OutboundEvent.INTERACTION_REQUESTED) {
    if (!turn) return { action: Action.FALLBACK, owner: "interaction_without_turn", detail: "no_active_card" };
    if (turn.phase === TurnPhase.PAUSED) {
      return { action: Action.IGNORE, owner: "interaction_already_paused", detail: "already_paused" };
    }
    if (turn.phase !== TurnPhase.STREAMING && !(turn.phase === TurnPhase.SEALING && turn.pausePending)) {
      return { action: Action.FALLBACK, owner: "interaction_without_stream", detail: "no_active_card" };
    }
    return {
      action: Action.PAUSE_INTERACTION,
      owner: turn.phase === TurnPhase.SEALING ? "interaction_window_hit" : "interaction_pause",
    };
  }

  if (name === OutboundEvent.INTERACTION_RESOLVED) {
    if (!turn || turn.phase !== TurnPhase.PAUSED) {
      return { action: Action.IGNORE, owner: "interaction_resolve_ignored", detail: "not_paused" };
    }
    return { action: Action.RESUME_INTERACTION, owner: "interaction_resume" };
  }

  if (ANSWER_EVENTS.has(name)) {
    if (!turn || turn.phase === TurnPhase.SEALED) {
      return { action: Action.FALLBACK, owner: "answer_no_active_card", detail: "no_active_card" };
    }
    if (turn.phase === TurnPhase.CREATING) return { action: Action.BUFFER_PENDING, owner: "answer_buffered_creating" };
    if (turn.phase === TurnPhase.PAUSED) {
      if (name === OutboundEvent.ANSWER_FINAL) {
        return { action: Action.ANSWER_FINAL_NOW, owner: "answer_final_paused" };
      }
      return { action: Action.BUFFER_RESUME, owner: "answer_buffered_paused" };
    }
    if (turn.phase === TurnPhase.SEALING) {
      return { action: Action.FALLBACK, owner: "answer_sealing_in_progress", detail: "sealing_in_progress" };
    }
    if (name === OutboundEvent.ANSWER_FINAL) {
      return settings.clarifyWindowSec > 0
        ? { action: Action.ANSWER_FINAL_WINDOW, owner: "answer_final_window" }
        : { action: Action.ANSWER_FINAL_NOW, owner: "answer_final_direct" };
    }
    return { action: Action.STREAM_ANSWER, owner: "answer_stream" };
  }

  if (PANEL_EVENTS.has(name)) {
    if (!turn || turn.phase === TurnPhase.SEALED) {
      return { action: Action.FALLBACK, owner: "panel_no_active_card", detail: "no_active_card" };
    }
    if (turn.phase === TurnPhase.CREATING) return { action: Action.BUFFER_PENDING, owner: "panel_buffered_creating" };
    if (turn.phase === TurnPhase.PAUSED) return { action: Action.BUFFER_PENDING, owner: "panel_buffered_paused" };
    if (turn.phase === TurnPhase.SEALING) {
      return { action: Action.FALLBACK, owner: "panel_sealing_in_progress", detail: "sealing_in_progress" };
    }
    return { action: Action.PANEL_EVENT, owner: "panel_apply" };
  }

  if (name === OutboundEvent.TURN_ENDED) {
    if (!turn) return { action: Action.IGNORE, owner: "turn_ended_idle", detail: "no_active_turn" };
    return { action: Action.ANSWER_FINAL_NOW, owner: "turn_ended" };
  }

  return { action: Action.FALLBACK, owner: "unrouted_event", detail: "unknown_event" };
}

/** 守卫注册表（冻结）：转移 → 所有者 */
export const GUARD_OWNERS: Readonly<Record<string, string>> = Object.freeze({
  "turn.start×IDLE": "turn_start_fresh",
  "turn.start×同id": "turn_start_idempotent",
  "turn.start×异id": "turn_start_supersede",
  "turn.abort×ACTIVE": "turn_abort",
  "turn.abort×IDLE/SEALED": "turn_abort_no_active_turn",
  "turn.abort×SEALED(同id)": "turn_abort_idempotent",
  "answer.*×IDLE/SEALED": "answer_no_active_card",
  "answer.*×STREAMING": "answer_stream",
  "answer.final×STREAMING(窗口开)": "answer_final_window",
  "answer.final×STREAMING(窗口关)": "answer_final_direct",
  "answer.*×CREATING": "answer_buffered_creating",
  "answer.*×PAUSED": "answer_buffered_paused",
  "answer.final×PAUSED": "answer_final_paused",
  "answer.*×SEALING": "answer_sealing_in_progress",
  "panel.*×IDLE/SEALED": "panel_no_active_card",
  "panel.*×STREAMING": "panel_apply",
  "panel.*×CREATING": "panel_buffered_creating",
  "panel.*×PAUSED": "panel_buffered_paused",
  "panel.*×SEALING": "panel_sealing_in_progress",
  "interaction.requested×STREAMING": "interaction_pause",
  "interaction.requested×PAUSED": "interaction_already_paused",
  "interaction.requested×无流式卡": "interaction_without_stream",
  "interaction.requested×SEALING(窗口挂起)": "interaction_window_hit",
  "interaction.resolved×PAUSED": "interaction_resume",
  "interaction.resolved×非PAUSED": "interaction_resolve_ignored",
  "turn.ended×IDLE": "turn_ended_idle",
  "turn.ended×ACTIVE": "turn_ended",
  "deliver×任意": "deliver_bypass",
  "回合域帧×异id": "stale_turn_frame",
  "未路由事件": "unrouted_event",
});
