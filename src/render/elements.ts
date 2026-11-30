/**
 * CardKit 2.0 元素原语（03-card-schema §2）——wire 结构按前代生产验证形态。
 *
 * 红线（前代取证）：「action」容器在 Card 2.0 已废弃（230099/200861），
 * button 必须是顶层元素；select_static 的 value 用序号字符串，文本在引擎
 * 持有的原值里（clarify.ts 同源）。
 */

import { sanitizeMarkdown } from "./md.js";
import { LOCALES, iconFor, i18nText, t, titleFor, type Theme } from "./theme.js";
import type { FooterStats, PanelRow } from "./state.js";

export const ANSWER_ELEMENT_ID = "answer_content";
export const PANEL_ELEMENT_ID = "agent_panel";
export const FOOTER_ELEMENT_ID = "footer_note";
export const STOP_BUTTON_ID = "lsp_stop";
export const LOADING_ELEMENT_ID = "loading";

export const FEISHU_ELEMENT_LIMIT = 200;

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function rowStatus(row: PanelRow, theme: Theme): string {
  if (row.kind === "tool") {
    return row.pending ? textEn(theme, "status_running") : formatDuration(row.durationMs ?? 0);
  }
  if (row.kind === "thinking") return row.roundFinalized ? "" : textEn(theme, "status_thinking");
  if (row.kind === "subagent") return row.subagentStatus ?? "";
  return "";
}

function textEn(theme: Theme, key: string): string {
  return i18nText(theme, key).content as string;
}

function planLines(row: PanelRow): string {
  const steps = row.planSteps ?? [];
  const done = steps.filter((s) => s.status === "done" || s.status === "completed").length;
  const lines = steps.map((s) => {
    const mark = s.status === "done" || s.status === "completed" ? "✓" : s.status === "running" ? "◐" : "○";
    return `${mark} ${escapeInline(s.title)}`;
  });
  return [`**${done}/${steps.length}**`, ...lines].join("\n");
}

/** 面板行 → 卡片子元素（每行一个 div，结构化，不含文本猜测） */
export function buildPanelRow(row: PanelRow, theme: Theme): Record<string, unknown> {
  if (row.kind === "tool") {
    const icon = iconFor(theme, row.toolName ?? "");
    const title = titleFor(theme, row.toolName ?? "");
    const status = rowStatus(row, theme);
    // 先卫生化，再替换内嵌反引号、合并换行；代码定界符不占详情的 200 字预算。
    const rawDetail = escapeInline(row.toolDetail ?? "").replace(/`/g, "'").replace(/\n/g, " ");
    const detail = rawDetail.length > 200 ? `${rawDetail.slice(0, 199)}…` : rawDetail;
    const content = `**${escapeInline(title)}**${status ? ` · ${status}` : ""}${detail ? `\n\`${detail}\`` : ""}`;
    return {
      tag: "div",
      icon: { tag: "standard_icon", token: icon.token, size: "16px 16px", ...(icon.color ? { color: icon.color } : {}) },
      text: { tag: "lark_md", content },
    };
  }
  if (row.kind === "thinking") {
    const titles = row.roundIndex ? t(theme, "round_n", String(row.roundIndex)) : ["", ""];
    const elapsed = row.roundElapsedMs ? ` · ${formatDuration(row.roundElapsedMs)}` : "";
    const summary = escapeInline(row.text ?? "").slice(0, 600);
    const content = (title: string) => `${title ? `**${escapeInline(title)}**` : ""}${elapsed}\n${summary}`.trim();
    const en = content(titles[0]!);
    const zh = content(titles[1]!);
    return {
      tag: "div",
      icon: { tag: "standard_icon", token: "robot-add_outlined", size: "16px 16px", color: "grey" },
      text: { tag: "lark_md", content: en, i18n_content: { en_us: en, zh_cn: zh, zh_tw: zh } },
    };
  }
  if (row.kind === "file") {
    const action = row.fileAction ?? "edit";
    return {
      tag: "div",
      icon: { tag: "standard_icon", token: "edit_outlined", size: "16px 16px", color: "grey" },
      text: {
        tag: "lark_md",
        content: `**${escapeInline(action)}** \`${escapeInline(row.filePath ?? "")}\`${
          row.additions || row.deletions ? ` +${row.additions ?? 0} −${row.deletions ?? 0}` : ""
        }`,
      },
    };
  }
  if (row.kind === "plan") {
    return {
      tag: "div",
      icon: { tag: "standard_icon", token: "todo_outlined", size: "16px 16px", color: "grey" },
      text: { tag: "lark_md", content: planLines(row) },
    };
  }
  if (row.kind === "subagent") {
    return {
      tag: "div",
      icon: { tag: "standard_icon", token: "robot-add_outlined", size: "16px 16px", color: "grey" },
      text: {
        tag: "lark_md",
        content: `**${escapeInline(row.text ?? "subagent")}**${row.subagentStatus ? ` · ${escapeInline(row.subagentStatus)}` : ""}`,
      },
    };
  }
  if (row.kind === "notice") {
    const icon = row.level === "warn"
      ? { token: "warning_outlined", color: "orange" }
      : row.level === "error"
        ? { token: "ban_outlined", color: "red" }
        : { token: "info_outlined", color: "grey" };
    return {
      tag: "div",
      icon: { tag: "standard_icon", ...icon, size: "16px 16px" },
      text: { tag: "lark_md", content: escapeInline(row.text ?? "").slice(0, 600) },
    };
  }
  const levelIcon = row.level === "warn" ? "⚠️ " : row.level === "error" ? "⛔ " : "💬 ";
  return { tag: "div", text: { tag: "lark_md", content: levelIcon + escapeInline(row.text ?? "").slice(0, 600) } };
}

/** 面板容器（懒渲染：无行时整块不出现） */
export function buildPanelElement(
  rows: PanelRow[],
  theme: Theme,
  title: string,
  expanded = false,
): Record<string, unknown> | null {
  if (rows.length === 0) return null;
  return {
    tag: "collapsible_panel",
    element_id: PANEL_ELEMENT_ID,
    expanded,
    header: {
      title: { tag: "markdown", content: sanitizeMarkdown(title || theme.panelTitleDefault) },
      vertical_align: "center",
      icon: { tag: "standard_icon", token: "down_outlined", size: "16px 16px" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    border: { color: "grey", corner_radius: "5px" },
    vertical_spacing: "8px",
    // 给面板容器、answer、停止按钮及页脚预留顶层元素预算。
    elements: enforceElementLimit(rows.map((r) => buildPanelRow(r, theme)), FEISHU_ELEMENT_LIMIT - 4),
  };
}

export function buildAnswerElement(content: string): Record<string, unknown> {
  return { tag: "markdown", element_id: ANSWER_ELEMENT_ID, content };
}

/** 页脚（定稿后一次性出现；重复定稿不重放） */
export function buildFooterElements(stats: FooterStats, theme: Theme): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [{ tag: "hr" }];
  const content = (language: 0 | 1): string => {
    const label = (key: string) => t(theme, key)[language];
    const parts: string[] = [];
    if (stats.durationMs) parts.push(`${label("footer_duration")} ${formatDuration(stats.durationMs)}`);
    if (stats.model) parts.push(`${label("footer_model")} ${stats.model}`);
    if (stats.contextMax) parts.push(`${label("cost_context")} ${stats.contextUsed ?? 0}/${stats.contextMax}`);
    if (stats.usage) {
      parts.push(
        `${label("cost_tokens")} ${stats.usage.inputTokens}↑/${stats.usage.outputTokens}↓` +
          (stats.usage.reasoningTokens ? ` (reason ${stats.usage.reasoningTokens})` : ""),
      );
    }
    if (stats.jobId) parts.push(`${label("footer_job")} ${stats.jobId}`);
    if (stats.isAborted) {
      const reason = stats.abortReason === "user_stop" ? "" : stats.abortReason;
      parts.push(`**${label("stopped")}**${reason ? ` · ${reason}` : ""}`);
    }
    if (stats.isError) parts.push(`**${label("status_failed")}**`);
    return sanitizeMarkdown(parts.join(" · "));
  };
  const en = content(0);
  const zh = content(1);
  if (en || zh) {
    out.push({
      tag: "markdown", element_id: FOOTER_ELEMENT_ID, content: en,
      i18n_content: { en_us: en, zh_cn: zh, zh_tw: zh },
    });
  }
  return out;
}

/** 停止按钮（顶层 button；回调值命名空间 lsp_control） */
export function buildStopButton(): Record<string, unknown> {
  return {
    tag: "button",
    element_id: STOP_BUTTON_ID,
    text: { tag: "plain_text", content: "Stop", i18n_content: { zh_cn: "停止", zh_tw: "停止", en_us: "Stop" } },
    type: "default",
    behaviors: [{ type: "callback", value: { lsp_control: "stop" } }],
  };
}

/** 元素数量安全网（超过 200 时从尾部折叠，保页脚与终值） */
export function enforceElementLimit(
  elements: Record<string, unknown>[],
  limit = FEISHU_ELEMENT_LIMIT,
): Record<string, unknown>[] {
  if (elements.length <= limit) return elements;
  const head = elements.slice(0, limit - 1);
  const dropped = elements.length - head.length;
  head.push({ tag: "div", text: { tag: "lark_md", content: `…(+${dropped})` } });
  return head;
}

export function escapeInline(text: string): string {
  return sanitizeMarkdown(text).replace(/\r/g, "");
}

/** 卡壳（CardKit 2.0） */
export function cardShell(
  elements: Record<string, unknown>[],
  opts: { streaming?: boolean; locales?: readonly string[]; summary?: string } = {},
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    streaming_mode: opts.streaming ?? false,
    update_multi: true,
    // locales 必须是数组：飞书按它决定 i18n_content 的落地语言
    locales: opts.locales ? [...opts.locales] : [...LOCALES],
  };
  if (opts.summary) config.summary = { content: sanitizeMarkdown(opts.summary).slice(0, 120) };
  return {
    schema: "2.0",
    config,
    body: { elements: enforceElementLimit(elements) },
  };
}
