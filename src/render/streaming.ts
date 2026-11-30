/**
 * 流式卡三产物 + 字节预算裁剪（03-card-schema §4/§6）。
 *
 * 裁剪顺序是生产定的（前代 OPT-1c）：interim 行 → thinking 历史轮（保当前轮）
 * → answer 尾部截断；页脚与 answer 终值永不裁（终值超限信任 200860 确定性
 * 拒收 → 引擎降级红线兜住，消息永不丢）。
 */

import { CARD_BYTE_BUDGET, measureCardBytes } from "../transport/budget.js";
import { buildAnswerElement, buildFooterElements, buildPanelElement, buildStopButton, cardShell } from "./elements.js";
import { sanitizeMarkdown, truncateTail } from "./md.js";
import type { PanelRow, RenderState } from "./state.js";
import { t, type Theme } from "./theme.js";

export interface TrimReport {
  trimmedInterim: number;
  trimmedThinkingRounds: number;
  answerTruncated: boolean;
  bytes: number;
}

function rowsBytes(
  rows: PanelRow[],
  theme: Theme,
  state: RenderState,
  streaming: boolean,
  panelDefaultExpanded: boolean,
): number {
  return measureCardBytes(renderCard(state, theme, { streaming, rows }, panelDefaultExpanded).card);
}
function renderCard(
  state: RenderState,
  theme: Theme,
  opts: { streaming: boolean; rows?: PanelRow[]; withFooter?: boolean },
  panelDefaultExpanded = false,
): { card: Record<string, unknown> } {
  const rows = opts.rows ?? state.panelRows;
  const elements: Record<string, unknown>[] = [];
  const panel = buildPanelElement(rows, theme, state.panelTitle, panelDefaultExpanded);
  if (panel) elements.push(panel);
  elements.push(buildAnswerElement(sanitizeMarkdown(state.answer)));
  if (opts.streaming) elements.push(buildStopButton());
  if (opts.withFooter && state.footer) elements.push(...buildFooterElements(state.footer, theme));
  return { card: cardShell(elements, { streaming: opts.streaming, summary: state.answer.slice(0, 120) }) };
}

export interface TrimResult {
  state: RenderState;
  report: TrimReport;
}

/** 裁剪到预算内（纯函数：不改输入，返回新状态与打点） */
export function trimToBudget(
  state: RenderState,
  theme: Theme,
  budget = CARD_BYTE_BUDGET,
  panelDefaultExpanded = false,
): TrimResult {
  const report: TrimReport = { trimmedInterim: 0, trimmedThinkingRounds: 0, answerTruncated: false, bytes: 0 };
  const streaming = !state.footer;
  let rows = [...state.panelRows];
  let answer = state.answer;

  const currentRound = rows.reduce((max, r) => (r.kind === "thinking" ? Math.max(max, r.roundIndex ?? 0) : max), 0);
  const size = () => rowsBytes(rows, theme, { ...state, answer, panelRows: rows }, streaming, panelDefaultExpanded);

  // 1) interim 行（最早的先丢）
  while (size() > budget) {
    const idx = rows.findIndex((r) => r.kind === "interim");
    if (idx < 0) break;
    rows.splice(idx, 1);
    report.trimmedInterim += 1;
  }
  // 2) thinking 历史轮（保当前轮）
  while (size() > budget) {
    const idx = rows.findIndex((r) => r.kind === "thinking" && (r.roundIndex ?? 0) < currentRound);
    if (idx < 0) break;
    rows.splice(idx, 1);
    report.trimmedThinkingRounds += 1;
  }
  // 3) answer 尾部截断（保留结尾——用户最关心结论）
  if (size() > budget) {
    const note = t(theme, "truncated")[0].replace("…(truncated)", "\n\n…(truncated)\n\n");
    let limit = Math.max(1000, Math.floor(budget / 2));
    while (size() > budget && limit > 200) {
      answer = truncateTail(state.answer, limit, note);
      report.answerTruncated = true;
      limit = Math.floor(limit / 2);
    }
  }
  report.bytes = size();
  return { state: { ...state, answer, panelRows: rows }, report };
}

/** 建卡用初始卡（空 answer + 停止按钮；面板懒渲染不出） */
export function renderInitialCard(theme: Theme): Record<string, unknown> {
  return renderCard({ answer: "", panelRows: [], panelTitle: theme.panelTitleDefault }, theme, { streaming: true }).card;
}

/** 流式中全量卡（面板 + answer + 停止按钮） */
export function renderFullCard(state: RenderState, theme: Theme, panelDefaultExpanded = false): Record<string, unknown> {
  return renderCard(state, theme, { streaming: true }, panelDefaultExpanded).card;
}

/** 定稿卡（关流式 + 页脚；无停止按钮） */
export function renderSealedCard(state: RenderState, theme: Theme, panelDefaultExpanded = false): Record<string, unknown> {
  return renderCard(state, theme, { streaming: false, withFooter: true }, panelDefaultExpanded).card;
}

/** 定稿第一步发送的 answer 终值（不经过面板/页脚） */
export function finalAnswerContent(state: RenderState): string {
  return sanitizeMarkdown(state.answer);
}

export function footerSummary(state: RenderState): string {
  const footer = state.footer;
  if (!footer) return "";
  const parts: string[] = [];
  if (footer.durationMs) parts.push(`${Math.round(footer.durationMs / 1000)}s`);
  if (footer.model) parts.push(footer.model);
  if (footer.isAborted) parts.push("stopped");
  if (footer.isError) parts.push("error");
  return parts.join(" · ");
}

export { measureCardBytes };
