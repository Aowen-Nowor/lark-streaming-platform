/**
 * 主题与文案 — 03-card-schema §3。i18n 双语（en 默认 content，zh_cn / zh_tw 共用简体文案），
 * 与飞书卡片 i18n 约定一致；品牌化只换 theme，不碰渲染代码。
 * 图标 token：https://open.feishu.cn/document/feishu-cards/enumerations-for-icons
 * 颜色值：https://open.feishu.cn/document/feishu-cards/enumerations-for-fields-related-to-color（2024-09-18 更新）
 * header.template 与 text_tag 颜色是另两套枚举，勿混用。
 */

export interface ToolIcon {
  token: string;
  color?: string;
}

export interface Theme {
  /** 工具名 → 官方图标 token */
  toolIcons: Record<string, ToolIcon>;
  /** 工具名 → 中文标题（缺省用工具名本身） */
  toolTitles: Record<string, string>;
  text: Record<string, [string, string]>;
  panelTitleDefault: string;
  reasoningLevel: string;
}

export const LOCALES = ["en_us", "zh_cn", "zh_tw"] as const;

const DEFAULT_TEXT: Record<string, [string, string]> = {
  agent_process: ["agent loop", "agent loop"],
  round_n: ["Round {}", "第 {} 轮"],
  clarify_wait: ["Waiting for your answer…", "等待你的回答…"],
  clarify_select_placeholder: ["Pick an option", "选择一个选项"],
  clarify_input_placeholder: ["Or type your own answer", "或直接输入你的回答"],
  clarify_selected: ["Selected: {}", "已选择：{}"],
  clarify_submitted: ["Submitted, waiting for the agent", "已提交，等待 agent 继续"],
  clarify_confirmed: ["Confirmed", "已确认"],
  clarify_expired: ["This question has expired", "这个问题已过期"],
  clarify_unauthorized: ["You are not allowed to answer this question", "你没有权限回答这个问题"],
  clarify_retry: ["Submit again", "重新提交"],
  approve: ["Allow once", "允许一次"],
  deny: ["Deny", "拒绝"],
  approval_title: ["Approval required", "需要确认"],
  stop: ["Stop", "停止"],
  stopped: ["Stopped", "已停止"],
  interrupted: ["Interrupted", "已中断"],
  status_running: ["running", "运行中"],
  status_done: ["done", "完成"],
  status_failed: ["failed", "失败"],
  status_thinking: ["thinking", "思考中"],
  cost_context: ["context", "上下文"],
  cost_tokens: ["tokens", "tokens"],
  footer_duration: ["took", "耗时"],
  footer_model: ["model", "模型"],
  footer_job: ["job", "任务"],
  truncated: ["…(truncated)", "…（已截断）"],
  plan_title: ["Plan", "计划"],
  no_content: ["(no content)", "（无内容）"],
};

const DEFAULT_ICONS: Record<string, ToolIcon> = {
  terminal: { token: "code_outlined", color: "grey" },
  run_command: { token: "code_outlined", color: "grey" },
  shell: { token: "code_outlined", color: "grey" },
  read_file: { token: "doc_outlined", color: "blue" },
  write_file: { token: "edit_outlined", color: "green" },
  patch: { token: "edit_outlined", color: "green" },
  edit: { token: "edit_outlined", color: "green" },
  web_search: { token: "search_outlined", color: "purple" },
  search_files: { token: "search_outlined", color: "purple" },
  grep: { token: "search_outlined", color: "purple" },
  browser: { token: "language_outlined", color: "purple" },
  image: { token: "image_outlined", color: "turquoise" },
  task: { token: "todo_outlined", color: "blue" },
  todo: { token: "todo_outlined", color: "blue" },
  default: { token: "app_outlined", color: "grey" },
};

export const DEFAULT_THEME: Theme = {
  toolIcons: DEFAULT_ICONS,
  toolTitles: {},
  text: DEFAULT_TEXT,
  panelTitleDefault: "agent loop",
  reasoningLevel: "",
};

export function t(theme: Theme, key: string, ...args: string[]): [string, string] {
  const pair = theme.text[key] ?? DEFAULT_TEXT[key] ?? [key, key];
  const format = (s: string) => args.reduce((acc, arg) => acc.replace("{}", arg), s);
  return [format(pair[0]), format(pair[1])];
}

export function textEn(theme: Theme, key: string, ...args: string[]): string {
  return t(theme, key, ...args)[0];
}

export function iconFor(theme: Theme, toolName: string): ToolIcon {
  return theme.toolIcons[toolName] ?? theme.toolIcons.default ?? DEFAULT_ICONS.default!;
}

export function titleFor(theme: Theme, toolName: string): string {
  return theme.toolTitles[toolName] ?? toolName;
}

/** 构造 i18n 文本节点（label / content 同时给 en 与 zh） */
export function i18nText(theme: Theme, key: string, ...args: string[]): Record<string, unknown> {
  const [en, zh] = t(theme, key, ...args);
  return { tag: "lark_md", content: en, i18n_content: { zh_cn: zh, zh_tw: zh, en_us: en } };
}
