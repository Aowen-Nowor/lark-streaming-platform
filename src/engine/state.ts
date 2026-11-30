/**
 * 回合状态机与 per-chat 盒（02-engine §1/§3）。
 *
 * - TurnPhase：CREATING → STREAMING ⇄ PAUSED → SEALING → SEALED；IDLE 不是枚举，
 *   `box.turn === null` 即 IDLE。
 * - ChatHealth 正交于回合：一个回合失败后同 chat 后续回合仍可恢复。
 * - 背压：队列上限 pendingMax，满即 FALLBACK——背压就是另一种降级。
 */

import { emptyState, type RenderState } from "../render/state.js";
import type { Interaction } from "../protocol/types.js";
import type { EngineSettings } from "./settings.js";

export const TurnPhase = {
  CREATING: "creating",
  STREAMING: "streaming",
  PAUSED: "paused",
  SEALING: "sealing",
  SEALED: "sealed",
} as const;
export type TurnPhase = (typeof TurnPhase)[keyof typeof TurnPhase];

export const ChatHealth = {
  OK: "ok",
  DEGRADED: "degraded",
  RECOVERING: "recovering",
} as const;
export type ChatHealth = (typeof ChatHealth)[keyof typeof ChatHealth];

export interface TurnState {
  chatId: string;
  turnId: string;
  threadId?: string;
  cardId: string;
  messageId: string;
  replyTo: string;
  title: string;
  phase: TurnPhase;
  aborted: boolean;
  abortReason: string;
  seq: number;
  streamSessionAt: number;
  render: RenderState;
  presentedAnswer: string;
  createdAt: number;
  turnStartedAt: number;
  lastActivity: number;
  pausedAt: number;
  sealedAt: number;
  sealFailed: boolean;
  /** 正文已送达但关闭未确认：不得触发原生正文重复投递。 */
  sealCloseFailed: boolean;
  panelDirty: boolean;
  pausePending: boolean;
  /** 交互（澄清/审批）当前挂起项 */
  interaction?: Interaction;
  interactionMessageId: string;
  pauseRowPresent: boolean;
  lastSeenSeq: number;
  lastRoundClosed: number;
}

export function newTurn(chatId: string, turnId: string, now: number): TurnState {
  return {
    chatId,
    turnId,
    cardId: "",
    messageId: "",
    replyTo: "",
    title: "",
    phase: TurnPhase.CREATING,
    aborted: false,
    abortReason: "",
    seq: 0,
    streamSessionAt: now,
    render: emptyState(),
    presentedAnswer: "",
    createdAt: now,
    turnStartedAt: now,
    lastActivity: now,
    pausedAt: 0,
    sealedAt: 0,
    sealFailed: false,
    sealCloseFailed: false,
    panelDirty: false,
    pausePending: false,
    interactionMessageId: "",
    pauseRowPresent: false,
    lastSeenSeq: -1,
    lastRoundClosed: 0,
  };
}

export interface ChatBox {
  chatId: string;
  turn: TurnState | null;
  sealed: TurnState[];
  health: ChatHealth;
  degradedUntil: number;
  degradeCount: number;
  lastError: string;
  /** 串行执行链（chat 内严格串行，跨 chat 并行——替代 Python 版的单消费者协程） */
  chain: Promise<unknown>;
  queueDepth: number;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  closing: boolean;
}

export function newChatBox(chatId: string): ChatBox {
  return {
    chatId,
    turn: null,
    sealed: [],
    health: ChatHealth.OK,
    degradedUntil: 0,
    degradeCount: 0,
    lastError: "",
    chain: Promise.resolve(),
    queueDepth: 0,
    timers: new Map(),
    closing: false,
  };
}

/** 面板动态标题（前代 _panel_title 语义：自定义标题 + 总耗时） */
export function panelTitleFor(turn: TurnState, now: number, defaultTitle: string): string {
  const elapsed = Math.max(0, now - turn.turnStartedAt);
  const base = turn.title || elapsed >= 1 ? turn.title || defaultTitle : "";
  return base ? `${base} · ${elapsed.toFixed(1)}s` : "";
}

export interface Timeline {
  now(): number;
}

export type { EngineSettings };
