/**
 * 回合外静态卡（deliver）— 03-card-schema §8 / 前代 build_cron_card 语义。
 * job_id 溯源行保留（cron 家族识别，Phase 6 F3 修复的落点）。
 */

import { cardShell, escapeInline } from "./elements.js";
import { sanitizeMarkdown } from "./md.js";
import { i18nText, type Theme } from "./theme.js";

export interface DeliverOptions {
  title?: string;
  jobId?: string;
}

export function renderDeliverCard(text: string, theme: Theme, opts: DeliverOptions = {}): Record<string, unknown> {
  const body = sanitizeMarkdown(text).trim();
  const elements: Record<string, unknown>[] = [];
  if (opts.title) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: `**${escapeInline(opts.title).slice(0, 200)}**` } });
  }
  // 空 body 占位红线：不允许投出一张只有标题的空卡
  elements.push({ tag: "markdown", content: body || i18nText(theme, "no_content").content });
  if (opts.jobId) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: `job ${opts.jobId}` }],
    });
  }
  return cardShell(elements, { summary: body.slice(0, 120) });
}
