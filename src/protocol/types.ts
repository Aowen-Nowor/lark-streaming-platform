/**
 * LSEP/2 协议类型 — 入站 intent / 出站事件 / 交互 / 控制（01-protocol）。
 *
 * 本文件是协议的唯一类型事实源；校验逻辑在 `validate.ts`。类型全部显式
 * （不用泛型推导技巧），因为协议是对外契约，可读性优先于类型体操。
 */

export const PROTOCOL_VERSION = 2 as const;

/** 出站事件名（agent/runtime → 平台）。v1 子集原样保留，新增见 01-protocol §4。 */
export const OutboundEvent = {
  TURN_START: "turn.start",
  TURN_ABORT: "turn.abort",
  TURN_ENDED: "turn.ended",
  ANSWER_DELTA: "answer.delta",
  ANSWER_SNAPSHOT: "answer.snapshot",
  ANSWER_FINAL: "answer.final",
  REASONING_DELTA: "reasoning.delta",
  REASONING_END: "reasoning.end",
  TOOL_START: "tool.start",
  TOOL_UPDATED: "tool.updated",
  TOOL_END: "tool.end",
  THINKING_DELTA: "thinking.delta",
  THINKING_ROUND_END: "thinking.round.end",
  INTERIM: "interim",
  NOTICE: "notice",
  FILE_CHANGED: "file.changed",
  PLAN_UPDATED: "plan.updated",
  SUBAGENT_STARTED: "subagent.started",
  SUBAGENT_FINISHED: "subagent.finished",
  INTERACTION_REQUESTED: "interaction.requested",
  INTERACTION_RESOLVED: "interaction.resolved",
  USAGE: "usage",
  COMPACTION: "compaction",
  ARTIFACT: "artifact",
  CLARIFY_REQUEST: "clarify.request",
  CLARIFY_ANSWER: "clarify.answer",
  DELIVER: "deliver",
} as const;

export type OutboundEventName = (typeof OutboundEvent)[keyof typeof OutboundEvent];

/** 入站 intent（飞书 Edge → 平台 → runtime）。 */
export const InboundIntent = {
  USER_MESSAGE: "user.message",
  USER_COMMAND: "user.command",
  USER_STEER: "user.steer",
  USER_INTERRUPT: "user.interrupt",
  INTERACTION_RESPONSE: "interaction.response",
} as const;

export type InboundIntentName = (typeof InboundIntent)[keyof typeof InboundIntent];

export type Verdict = "consumed" | "fallback" | "degraded";

export interface Ack {
  frame_id: string;
  verdict: Verdict;
  message_id?: string;
  detail?: string;
}

export interface Attachment {
  /** 平台内部引用（下载后的本地路径或对象存储 key），不是飞书 file_key */
  ref: string;
  kind: "image" | "file" | "audio" | "video";
  name?: string;
  mime?: string;
}

export interface InboundEnvelope {
  v: typeof PROTOCOL_VERSION;
  intent: InboundIntentName;
  frame_id: string;
  chat_id: string;
  /** 群内话题/回复线程根；缺省 = 该 chat 的主会话 */
  thread_id?: string;
  /** 触发本条输入的消息 id（回复锚定 + 去重键） */
  message_id?: string;
  /** 发送者 open_id（授权/审计） */
  sender_id?: string;
  text?: string;
  attachments?: Attachment[];
  reply_to?: string;
  command?: { name: string; args: string };
  interaction?: { request_id: string; choice?: string; text?: string };
  ts?: number;
}

export interface OutboundEnvelope {
  v: typeof PROTOCOL_VERSION;
  event: OutboundEventName;
  frame_id: string;
  chat_id: string;
  turn_id?: string;
  thread_id?: string;
  ts?: number;
  seq?: number;
  payload: Record<string, unknown>;
}

export type Envelope = InboundEnvelope | OutboundEnvelope;

/** 出站事件是否需要 turn_id（deliver 是回合外旁路）。 */
export const TURN_SCOPED: ReadonlySet<string> = new Set([
  OutboundEvent.TURN_START,
  OutboundEvent.TURN_ABORT,
  OutboundEvent.TURN_ENDED,
  OutboundEvent.ANSWER_DELTA,
  OutboundEvent.ANSWER_SNAPSHOT,
  OutboundEvent.ANSWER_FINAL,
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
  OutboundEvent.INTERACTION_REQUESTED,
  OutboundEvent.INTERACTION_RESOLVED,
  OutboundEvent.USAGE,
  OutboundEvent.COMPACTION,
  OutboundEvent.ARTIFACT,
  OutboundEvent.CLARIFY_REQUEST,
  OutboundEvent.CLARIFY_ANSWER,
]);

/** runtime 能力声明（03-runtimes）：核心按能力降级，不假设 agent 语义。 */
export interface Capabilities {
  /** 打字机粒度：token 增量 / 整条消息 / 仅终值 */
  answerStream: "token" | "message" | "final";
  reasoning: boolean;
  toolEvents: boolean;
  toolArgs: "full" | "preview" | "none";
  fileChanges: boolean;
  plan: boolean;
  subagents: boolean;
  interaction: { approval: boolean; question: boolean; secret: boolean };
  interrupt: boolean;
  steer: boolean;
  usage: boolean;
  compaction: boolean;
  attachments: "native" | "path" | "none";
  resume: boolean;
}

export const DEFAULT_CAPABILITIES: Capabilities = {
  answerStream: "final",
  reasoning: false,
  toolEvents: false,
  toolArgs: "none",
  fileChanges: false,
  plan: false,
  subagents: false,
  interaction: { approval: false, question: false, secret: false },
  interrupt: false,
  steer: false,
  usage: false,
  compaction: false,
  attachments: "none",
  resume: false,
};

export interface Interaction {
  id: string;
  kind: "clarify" | "approval" | "secret";
  title?: string;
  question: string;
  /** 审批类把命令原文/参数放这里（用户要看到他在批什么） */
  detail?: string;
  options?: { id: string; label: string }[];
  multi_select?: boolean;
  free_text?: boolean;
  timeout_sec?: number;
}

export interface InteractionResolution {
  request_id: string;
  choice?: string;
  text?: string;
}
