/**
 * 渲染输入模型 — 引擎维护、渲染层纯读（03-card-schema §2）。
 *
 * 红线：本层零文本解析。面板行是结构化对象（tool / thinking / interim /
 * notice / file / plan / subagent），字符串启发式只存在于 runtime 映射层。
 */

export type RowKind = "tool" | "thinking" | "interim" | "notice" | "file" | "plan" | "subagent";

export interface PanelRow {
  kind: RowKind;
  /** 正文（thinking / interim / notice / plan 摘要） */
  text?: string;
  level?: "info" | "warn" | "error";
  /** tool */
  toolName?: string;
  toolDetail?: string;
  pending?: boolean;
  durationMs?: number;
  /** thinking 轮次 */
  roundIndex?: number;
  roundFinalized?: boolean;
  roundElapsedMs?: number;
  /** file.changed */
  fileAction?: "add" | "edit" | "delete";
  filePath?: string;
  additions?: number;
  deletions?: number;
  /** subagent */
  subagentStatus?: string;
  /** plan */
  planSteps?: { id: string; title: string; status: string }[];
  /** 同一 id 的行原地改写（tool.updated / subagent.finished / plan.updated） */
  id?: string;
}

export interface FooterStats {
  durationMs?: number;
  model?: string;
  contextUsed?: number;
  contextMax?: number;
  reasoningEffort?: string;
  isError?: boolean;
  isAborted?: boolean;
  abortReason?: string;
  jobId?: string;
  usage?: { inputTokens: number; outputTokens: number; totalTokens?: number; reasoningTokens?: number };
}

export interface ClarifyForm {
  kind: "select" | "multi_select" | "input";
  question: string;
  options: string[];
  placeholder?: string;
}

export interface RenderState {
  /** 回答缓冲（delta 追加 / snapshot 替换） */
  answer: string;
  panelRows: PanelRow[];
  panelTitle: string;
  footer?: FooterStats;
  /** 交互卡（clarify/approval）当前态 */
  interaction?: { id: string; kind: string; state: "pending" | "confirmed" | "expired" | "denied" };
}

export const emptyState = (): RenderState => ({ answer: "", panelRows: [], panelTitle: "" });

export function withAnswer(state: RenderState, answer: string): RenderState {
  return { ...state, answer };
}

export function withRows(state: RenderState, panelRows: PanelRow[]): RenderState {
  return { ...state, panelRows };
}

export function withFooter(state: RenderState, footer: FooterStats): RenderState {
  return { ...state, footer };
}
