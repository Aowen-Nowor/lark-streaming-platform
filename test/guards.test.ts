import { describe, expect, it } from "vitest";
import { decide, GUARD_OWNERS } from "../src/engine/guards.js";
import { normalizeSettings } from "../src/engine/settings.js";
import { newChatBox, newTurn, TurnPhase, type ChatBox } from "../src/engine/state.js";
import { TURN_SCOPED, type OutboundEnvelope, type OutboundEventName } from "../src/protocol/types.js";

const settings = normalizeSettings();
const phases = [null, ...Object.values(TurnPhase)];
function boxAt(phase: TurnPhase | null): ChatBox {
  const box = newChatBox("chat");
  if (phase) { box.turn = newTurn("chat", "turn", 0); box.turn.phase = phase; }
  return box;
}
function event(event: OutboundEventName, turn_id = "turn"): OutboundEnvelope {
  return { v: 2, frame_id: "frame", chat_id: "chat", turn_id, event, payload: {} };
}

// Expectations are literal specification rows, never calculated from decide/GUARD_OWNERS.
const rows: [TurnPhase | null, OutboundEventName, string, string, boolean?, number?][] = [
  [null, "turn.start", "create_turn", "turn_start_fresh"],
  ["streaming", "turn.start", "ignore", "turn_start_idempotent"],
  ["streaming", "turn.abort", "seal_abort", "turn_abort"],
  [null, "turn.abort", "fallback", "turn_abort_no_active_turn"],
  [null, "turn.ended", "ignore", "turn_ended_idle"],
  ["streaming", "turn.ended", "answer_final_now", "turn_ended"],
  [null, "answer.delta", "fallback", "answer_no_active_card"],
  ["creating", "answer.delta", "buffer_pending", "answer_buffered_creating"],
  ["streaming", "answer.delta", "stream_answer", "answer_stream"],
  ["streaming", "answer.final", "answer_final_window", "answer_final_window"],
  ["streaming", "answer.final", "answer_final_now", "answer_final_direct", false, 0],
  ["paused", "answer.delta", "buffer_resume", "answer_buffered_paused"],
  ["paused", "answer.final", "answer_final_now", "answer_final_paused"],
  ["sealing", "answer.final", "fallback", "answer_sealing_in_progress"],
  [null, "tool.start", "fallback", "panel_no_active_card"],
  ["creating", "tool.start", "buffer_pending", "panel_buffered_creating"],
  ["paused", "tool.start", "buffer_pending", "panel_buffered_paused"],
  ["streaming", "tool.start", "panel_event", "panel_apply"],
  ["sealing", "tool.start", "fallback", "panel_sealing_in_progress"],
  ["streaming", "interaction.requested", "pause_interaction", "interaction_pause"],
  ["sealing", "interaction.requested", "pause_interaction", "interaction_window_hit", true],
  ["sealing", "interaction.requested", "fallback", "interaction_without_stream"],
  ["sealed", "interaction.requested", "fallback", "interaction_without_stream"],
  ["creating", "interaction.requested", "fallback", "interaction_without_stream"],
  [null, "interaction.requested", "fallback", "interaction_without_turn"],
  ["paused", "interaction.requested", "ignore", "interaction_already_paused"],
  ["paused", "interaction.resolved", "resume_interaction", "interaction_resume"],
  ["streaming", "interaction.resolved", "ignore", "interaction_resolve_ignored"],
  [null, "answer.final", "fallback", "answer_no_active_card"],
  ["sealed", "answer.snapshot", "fallback", "answer_no_active_card"],
  ["sealing", "answer.delta", "fallback", "answer_sealing_in_progress"],
  [null, "tool.start", "fallback", "panel_no_active_card"],
  ["sealed", "tool.start", "fallback", "panel_no_active_card"],
  ["sealing", "tool.start", "fallback", "panel_sealing_in_progress"],
];

describe("02-engine §5 guard table", () => {
  it.each(rows)("%s / %s → %s (%s)", (phase, name, action, owner, pending = false, window = 1.2) => {
    const box = boxAt(phase);
    if (box.turn) box.turn.pausePending = pending;
    const snapshot = box.turn ? structuredClone(box.turn) : null;
    expect(decide(box, event(name), { ...settings, clarifyWindowSec: window })).toMatchObject({ action, owner });
    expect(box.turn).toEqual(snapshot); // The guard must remain pure.
  });

  it("every registered owner has an independently specified transition", () => {
    const owners = new Set(rows.map((row) => row[3]));
    const box = boxAt("streaming");
    for (const [ev, expected] of [
      [event("turn.start", "new"), { action: "seal_and_create", owner: "turn_start_supersede" }],
      [event("deliver", "other"), { action: "deliver", owner: "deliver_bypass" }],
      [event("answer.delta", "old"), { action: "fallback", owner: "stale_turn_frame", detail: "no_active_card" }],
      [event("unknown.event" as OutboundEventName), { action: "fallback", owner: "unrouted_event", detail: "unknown_event" }],
    ] as const) {
      expect(decide(box, ev, settings)).toEqual(expected);
      owners.add(expected.owner);
    }
    const lateAbortBox = boxAt("streaming");
    lateAbortBox.sealed.push(newTurn("chat", "turn", 0));
    expect(decide(lateAbortBox, event("turn.abort"), settings)).toEqual({ action: "ignore", owner: "turn_abort_idempotent" });
    owners.add("turn_abort_idempotent");
    expect(Object.isFrozen(GUARD_OWNERS)).toBe(true);
    expect(Object.values(GUARD_OWNERS).filter((owner) => !owners.has(owner))).toEqual([]);
  });

  it.each(phases)("deliver bypass and non-paused resolution at %s", (phase) => {
    const box = boxAt(phase);
    expect(decide(box, event("deliver", "unrelated"), settings)).toEqual({ action: "deliver", owner: "deliver_bypass" });
    if (phase !== "paused") expect(decide(box, event("interaction.resolved"), settings)).toMatchObject({ action: "ignore", owner: "interaction_resolve_ignored" });
    if (phase && phase !== "sealed") expect(decide(box, event("turn.abort"), settings)).toMatchObject({ action: "seal_abort", owner: "turn_abort" });
  });

  it.each([...TURN_SCOPED].filter((name) => name !== "turn.start"))("stale %s never mutates the current turn", (name) => {
    for (const phase of Object.values(TurnPhase)) {
      expect(decide(boxAt(phase), event(name as OutboundEventName, "old"), settings)).toEqual({
        action: "fallback", owner: "stale_turn_frame", detail: "no_active_card",
      });
    }
  });

  it.each(["answer.delta", "answer.snapshot"] as const)("%s obeys every phase boundary", (name) => {
    const expected = [
      [null, "fallback", "answer_no_active_card"],
      ["creating", "buffer_pending", "answer_buffered_creating"],
      ["streaming", "stream_answer", "answer_stream"],
      ["paused", "buffer_resume", "answer_buffered_paused"],
      ["sealing", "fallback", "answer_sealing_in_progress"],
      ["sealed", "fallback", "answer_no_active_card"],
    ] as const;
    for (const [phase, action, owner] of expected) expect(decide(boxAt(phase), event(name), settings)).toMatchObject({ action, owner });
  });

  it.each([
    "reasoning.delta", "reasoning.end", "tool.start", "tool.updated", "tool.end",
    "thinking.delta", "thinking.round.end", "interim", "notice", "file.changed",
    "plan.updated", "subagent.started", "subagent.finished", "usage", "compaction", "artifact",
  ] as const)("panel event %s obeys every phase boundary", (name) => {
    const expected = [
      [null, "fallback", "panel_no_active_card"],
      ["creating", "buffer_pending", "panel_buffered_creating"],
      ["streaming", "panel_event", "panel_apply"],
      ["paused", "buffer_pending", "panel_buffered_paused"],
      ["sealing", "fallback", "panel_sealing_in_progress"],
      ["sealed", "fallback", "panel_no_active_card"],
    ] as const;
    for (const [phase, action, owner] of expected) expect(decide(boxAt(phase), event(name), settings)).toMatchObject({ action, owner });
  });

  it("late abort is idempotent even after a different turn starts", () => {
    const box = boxAt("streaming");
    box.sealed.push(newTurn("chat", "old", 0));
    expect(decide(box, event("turn.abort", "old"), settings)).toEqual({ action: "ignore", owner: "turn_abort_idempotent" });
  });
});
