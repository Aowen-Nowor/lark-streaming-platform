/**
 * 交互卡（澄清 / 审批 / 口令）——03-card-schema §5 五态。
 *
 * 命名空间：澄清沿用 v1 的 `lsp_clarify_action`（协议冻结，不因换语言改写）；
 * 审批/口令用 `lsp_interaction`。两者都是**顶层 button**（Card 2.0 的
 * 「action」容器已废弃，230099/200861 生产事故）。
 *
 * `secret` 类（sudo 口令）不落卡：卡片会留在群聊历史和搜索索引里。
 */

import { escapeInline, cardShell } from "./elements.js";
import { escapeMd, sanitizeMarkdown } from "./md.js";
import { i18nText, t, textEn, type Theme } from "./theme.js";
import type { Interaction, InteractionResolution } from "../protocol/types.js";

export const CLARIFY_CALLBACK_KEY = "lsp_clarify_action";
export const INTERACTION_CALLBACK_KEY = "lsp_interaction";
export const CONTROL_CALLBACK_KEY = "lsp_control";

export type InteractionState = "pending" | "confirmed" | "denied" | "expired" | "unauthorized";

export function clarifyCallbackValue(action: string, clarifyId: string): Record<string, string> {
  return { [CLARIFY_CALLBACK_KEY]: action, clarify_id: clarifyId };
}

export function interactionCallbackValue(choice: string, requestId: string): Record<string, string> {
  return { [INTERACTION_CALLBACK_KEY]: choice, request_id: requestId };
}

function labelButton(
  label: string,
  value: Record<string, string>,
  opts: { type?: "primary" | "danger" | "default"; id?: string } = {},
): Record<string, unknown> {
  return {
    tag: "button",
    ...(opts.id ? { element_id: opts.id } : {}),
    text: { tag: "plain_text", content: label },
    type: opts.type ?? "default",
    behaviors: [{ type: "callback", value }],
  };
}

/**
 * 待答态：问题 + 选项按钮 + 自定义输入（select 类同时给下拉）
 *
 * `options` 的 value 用序号字符串（wire 契约），文本由引擎持有的原值归一。
 */
export function renderInteractionPending(interaction: Interaction, theme: Theme): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  const titleKey = interaction.kind === "approval" ? "approval_title" : "clarify_wait";
  elements.push({
    tag: "div",
    icon: { tag: "standard_icon", token: interaction.kind === "approval" ? "lock_outlined" : "info_outlined", size: "20px 20px", color: interaction.kind === "approval" ? "orange" : "blue" },
    text: { tag: "lark_md", content: `**${escapeMd(sanitizeMarkdown(interaction.title ?? textEn(theme, titleKey)))}**` },
  });
  elements.push({ tag: "div", text: { tag: "lark_md", content: escapeMd(sanitizeMarkdown(interaction.question)) } });
  if (interaction.detail) {
    elements.push({ tag: "markdown", content: "```\n" + escapeInline(interaction.detail).slice(0, 2000) + "\n```" });
  }

  if (interaction.kind === "approval") {
    elements.push(
      labelButton(textEn(theme, "approve"), interactionCallbackValue("allow", interaction.id), {
        type: "primary",
        id: "btn_allow",
      }),
    );
    elements.push(
      labelButton(textEn(theme, "deny"), interactionCallbackValue("deny", interaction.id), {
        type: "danger",
        id: "btn_deny",
      }),
    );
    return cardShell(elements);
  }

  if (interaction.options?.length) {
    const lines = interaction.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${escapeMd(sanitizeMarkdown(o.label))}`);
    elements.push({ tag: "markdown", content: lines.join("\n") });
    elements.push({
      tag: "select_static",
      element_id: "interaction_select",
      placeholder: { tag: "plain_text", content: textEn(theme, "clarify_select_placeholder") },
      options: interaction.options.map((o, i) => ({
        text: { tag: "plain_text", content: `${String.fromCharCode(65 + i)}. ${sanitizeMarkdown(o.label)}` },
        value: String(i),
      })),
      behaviors: [{ type: "callback", value: interactionCallbackValue("select", interaction.id) }],
    });
  }
  if (interaction.options?.length && !interaction.free_text) {
    // 选项卡片：逐选项按钮（比下拉更少一次点击，且回调值稳定）
    for (const [i, option] of interaction.options.entries()) {
      elements.push(
        labelButton(sanitizeMarkdown(option.label), interactionCallbackValue(`option:${i}`, interaction.id), { id: `btn_opt_${i}` }),
      );
    }
  }
  if (interaction.free_text !== false) {
    elements.push({
      tag: "input",
      element_id: "interaction_input",
      placeholder: { tag: "plain_text", content: textEn(theme, "clarify_input_placeholder") },
      max_length: 500,
      name: "interaction_input",
      behaviors: [{ type: "callback", value: interactionCallbackValue("input", interaction.id) }],
    });
  }
  return cardShell(elements);
}

/** 终态卡：confirmed / denied / expired / unauthorized 四合一（零可交互控件） */
export function renderInteractionSettled(
  interaction: Interaction | null,
  state: Exclude<InteractionState, "pending">,
  theme: Theme,
  selected = "",
): Record<string, unknown> {
  const question = interaction ? escapeMd(sanitizeMarkdown(interaction.question)) : "";
  const elements: Record<string, unknown>[] = [];
  const icon =
    state === "confirmed"
      ? { token: "resolve_filled", color: "green" }
      : state === "denied"
        ? { token: "close_filled", color: "red" }
        : state === "unauthorized"
          ? { token: "warning_outlined", color: "red" }
          : { token: "time_outlined", color: "grey" };
  if (question) {
    elements.push({
      tag: "div",
      icon: { tag: "standard_icon", token: icon.token, size: "20px 20px", color: icon.color },
      text: { tag: "lark_md", content: `**${question}**` },
    });
  }
  if (selected) {
    const [en, zh] = t(theme, "clarify_selected", escapeMd(sanitizeMarkdown(selected)));
    elements.push({ tag: "div", text: { tag: "lark_md", content: en, i18n_content: { zh_cn: zh, zh_tw: zh, en_us: en } } });
  }
  const key =
    state === "confirmed" ? "clarify_confirmed" : state === "expired" ? "clarify_expired" : state === "unauthorized" ? "clarify_unauthorized" : "status_failed";
  elements.push({ tag: "div", text: i18nText(theme, key) });
  return cardShell(elements);
}

/** 回调载荷提取（rebuild 后的分辨率口径，供 Edge → 引擎使用） */
export function parseInteractionCallback(value: unknown): InteractionResolution | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const requestId = typeof v.request_id === "string" ? v.request_id : "";
  if (!requestId) return null;
  const choice = typeof v[INTERACTION_CALLBACK_KEY] === "string" ? (v[INTERACTION_CALLBACK_KEY] as string) : "";
  const text = typeof v.input === "string" ? (v.input as string) : undefined;
  return { request_id: requestId, choice: choice || undefined, text };
}
