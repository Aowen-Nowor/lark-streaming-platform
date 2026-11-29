import { describe, expect, it } from "vitest";

import {
  ANSWER_ELEMENT_ID,
  DEFAULT_THEME,
  FOOTER_ELEMENT_ID,
  i18nText,
  buildPanelRow,
  buildPanelElement,
  PANEL_ELEMENT_ID,
  STOP_BUTTON_ID,
  cardShell,
  renderDeliverCard,
  renderFullCard,
  renderInitialCard,
  renderInteractionPending,
  renderInteractionSettled,
  renderSealedCard,
  sanitizeMarkdown,
  trimToBudget,
  type PanelRow,
  type RenderState,
} from "../src/render/index.js";
import { CARD_BYTE_BUDGET, measureCardBytes } from "../src/transport/budget.js";

function elementIds(card: Record<string, unknown>): string[] {
  const body = (card.body ?? {}) as { elements?: Record<string, unknown>[] };
  return (body.elements ?? []).map((e) => String(e.element_id ?? e.tag ?? ""));
}

describe("卡片三产物", () => {
  it("默认卡壳声明繁体 locale，通用文案与停止按钮沿用简体中文", () => {
    const card = renderInitialCard(DEFAULT_THEME);
    expect(card.config).toMatchObject({ locales: ["en_us", "zh_cn", "zh_tw"] });
    expect(i18nText(DEFAULT_THEME, "round_n", "3")).toMatchObject({
      i18n_content: { en_us: "Round 3", zh_cn: "第 3 轮", zh_tw: "第 3 轮" },
    });
    const elements = (card.body as { elements: Record<string, unknown>[] }).elements;
    expect(elements.find((e) => e.element_id === STOP_BUTTON_ID)).toMatchObject({
      text: { i18n_content: { zh_cn: "停止", zh_tw: "停止" } },
    });
  });

  it("初始卡：answer 元素 + 停止按钮，无面板", () => {
    const card = renderInitialCard(DEFAULT_THEME);
    const ids = elementIds(card);
    expect(ids).toContain(ANSWER_ELEMENT_ID);
    expect(ids).toContain(STOP_BUTTON_ID);
    expect(ids).not.toContain(PANEL_ELEMENT_ID);
    expect((card.config as { streaming_mode: boolean }).streaming_mode).toBe(true);
  });

  it("流式卡：有面板时有 collapsible_panel", () => {
    const state: RenderState = {
      answer: "你好",
      panelRows: [{ kind: "tool", toolName: "terminal", toolDetail: "ls", pending: false, durationMs: 1200 }],
      panelTitle: "agent loop · 2.0s",
    };
    const ids = elementIds(renderFullCard(state, DEFAULT_THEME));
    expect(ids).toContain(PANEL_ELEMENT_ID);
    expect(ids).toContain(ANSWER_ELEMENT_ID);
  });

  it("定稿卡：关流式 + 有页脚 + 无停止按钮", () => {
    const state: RenderState = {
      answer: "终值",
      panelRows: [{ kind: "thinking", text: "检查目录", roundFinalized: true }],
      panelTitle: "L3 smoke",
      footer: { durationMs: 3200, model: "claude", usage: { inputTokens: 10, outputTokens: 5 } },
    };
    const card = renderSealedCard(state, DEFAULT_THEME);
    expect((card.config as { streaming_mode: boolean }).streaming_mode).toBe(false);
    expect(elementIds(card)).not.toContain(STOP_BUTTON_ID);
    expect(JSON.stringify(card)).toContain("tokens");
    const elements = (card.body as { elements: Record<string, unknown>[] }).elements;
    expect(elements[3]).toMatchObject({ tag: "markdown", element_id: FOOTER_ELEMENT_ID });
    expect(elements[3]?.content).toContain("claude");
    expect(JSON.stringify(card)).not.toContain('"tag":"note"');
  });
});

describe("折叠面板行样式", () => {
  it.each([
    { pending: true, durationMs: undefined, status: "running" },
    { pending: false, durationMs: 1200, status: "1.2s" },
  ])("工具标题加粗并保留状态 $status，第二行详情使用行内代码", ({ pending, durationMs, status }) => {
    const row = buildPanelRow({ kind: "tool", toolName: "terminal", toolDetail: "docker ps --format '{{.Names}}'", pending, durationMs }, DEFAULT_THEME);
    expect(row.icon).toMatchObject({ tag: "standard_icon", token: "terminal_outlined" });
    expect(row.text).toEqual({ tag: "lark_md", content: `**terminal** · ${status}\n\`docker ps --format '{{.Names}}'\`` });
  });

  it("详情内反引号和换行不能破坏行内代码，超长详情含省略号且不超过 200 字", () => {
    const row = buildPanelRow({ kind: "tool", toolName: "terminal", toolDetail: "echo `pwd`\n" + "x".repeat(210) }, DEFAULT_THEME);
    const content = (row.text as { content: string }).content;
    const detail = content.split("\n")[1]!;
    expect(detail).toBe("`echo 'pwd' " + "x".repeat(188) + "…`");
    expect(detail.slice(1, -1)).toHaveLength(200);
    expect(content.match(/`/g)).toHaveLength(2);
  });

  it("空详情不生成空代码，恰好 200 字时不截断", () => {
    expect(buildPanelRow({ kind: "tool", toolName: "terminal", pending: true }, DEFAULT_THEME).text)
      .toEqual({ tag: "lark_md", content: "**terminal** · running" });
    expect((buildPanelRow({ kind: "tool", toolDetail: "x".repeat(200) }, DEFAULT_THEME).text as { content: string }).content)
      .toContain(`\n\`${"x".repeat(200)}\``);
  });

  it("轮次标题使用双语模板，保留图标、耗时、多行普通正文与 600 字预算", () => {
    const summary = "检查目录\n执行命令\n" + "字".repeat(600);
    const row = buildPanelRow({ kind: "thinking", roundIndex: 1, roundElapsedMs: 2300, text: summary }, DEFAULT_THEME);
    const en = `**Round 1** · 2.3s\n${summary.slice(0, 600)}`;
    const zh = `**第 1 轮** · 2.3s\n${summary.slice(0, 600)}`;
    expect(row.icon).toMatchObject({ tag: "standard_icon", size: "16px 16px" });
    expect(row.text).toEqual({ tag: "lark_md", content: en, i18n_content: { en_us: en, zh_cn: zh, zh_tw: zh } });
    expect(JSON.stringify(row)).not.toContain("`");
  });

  it("轮次文案可由主题覆盖，缺少轮次和耗时时不伪造标题", () => {
    const theme = { ...DEFAULT_THEME, text: { ...DEFAULT_THEME.text, round_n: ["Step {}", "步骤 {}"] as [string, string] } };
    expect(buildPanelRow({ kind: "thinking", roundIndex: 2, text: "小结" }, theme).text).toMatchObject({
      content: "**Step 2**\n小结", i18n_content: { zh_cn: "**步骤 2**\n小结", zh_tw: "**步骤 2**\n小结" },
    });
    expect(buildPanelRow({ kind: "thinking", text: "小结" }, theme).text).toMatchObject({ content: "小结" });
  });

  it.each([
    { row: { kind: "plan", planSteps: [{ id: "1", title: "读取仓库", status: "done" }] } as PanelRow, token: "todo_outlined", content: "**1/1**\n✓ 读取仓库" },
    { row: { kind: "file", filePath: "src/index.ts", additions: 2, deletions: 1 } as PanelRow, token: "file_edit_outlined", content: "**edit** `src/index.ts` +2 −1" },
    { row: { kind: "subagent", text: "检查仓库", subagentStatus: "done" } as PanelRow, token: "robot-add_outlined", content: "**检查仓库** · done" },
  ])("$row.kind 行带左侧标准图标，正文保持原样", ({ row, token, content }) => {
    expect(buildPanelRow(row, DEFAULT_THEME)).toEqual({
      tag: "div",
      icon: { tag: "standard_icon", token, size: "16px 16px", color: "grey" },
      text: { tag: "lark_md", content },
    });
  });

  it("notice 行保留 emoji 前缀", () => {
    expect(buildPanelRow({ kind: "notice", level: "warn", text: "请注意" }, DEFAULT_THEME)).toEqual({
      tag: "div", text: { tag: "lark_md", content: "⚠️ 请注意" },
    });
  });

  it("代码详情在截断和加定界符前剥除 at，完整卡片载荷无 at", () => {
    const toolDetail = "x".repeat(190) + '<at user_id="ou_x">`所有人`</at><AT id=all/>保留`详情`';
    const card = renderFullCard({ answer: "回答", panelTitle: "agent loop", panelRows: [
      { kind: "tool", toolName: "terminal", toolDetail },
      { kind: "thinking", roundIndex: 1, text: '<at id=all></at>小结' },
    ] }, DEFAULT_THEME);
    expect(JSON.stringify(card)).not.toMatch(/<at\b/i);
    const panel = (card.body as { elements: Record<string, unknown>[] }).elements[0]!;
    const rows = panel.elements as { text: { content: string } }[];
    expect(rows[0]!.text.content).toContain(`\n\`${"x".repeat(190)}保留'详情'\``);
  });

  it("面板保持原 header 与间距，不生成未确认支持的 divider", () => {
    expect(buildPanelElement([], DEFAULT_THEME, "标题")).toBeNull();
    const panel = buildPanelElement([{ kind: "tool", toolName: "terminal" }, { kind: "thinking", roundIndex: 1, text: "小结" }], DEFAULT_THEME, "标题")!;
    expect(panel).toMatchObject({
      tag: "collapsible_panel", expanded: true, vertical_spacing: "8px",
      header: {
        title: { tag: "markdown", content: "标题" }, vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
        icon_position: "right", icon_expanded_angle: -180,
      },
    });
    expect((panel.elements as { tag: string }[]).map((e) => e.tag)).toEqual(["div", "div"]);
  });

  it("大量面板行受元素上限保护，同时保留 answer 与页脚", () => {
    const card = renderSealedCard({ answer: "终值", panelTitle: "agent loop", panelRows: Array.from({ length: 250 }, () => ({ kind: "tool", toolName: "terminal" })), footer: { model: "test" } }, DEFAULT_THEME);
    const elements = (card.body as { elements: Record<string, unknown>[] }).elements;
    const rows = elements[0]!.elements as Record<string, unknown>[];
    expect(elements.length + rows.length).toBeLessThanOrEqual(200);
    expect(rows.at(-1)).toMatchObject({ text: { content: "…(+55)" } });
    expect(elements.find((e) => e.element_id === ANSWER_ELEMENT_ID)?.content).toBe("终值");
    expect(elements.find((e) => e.element_id === FOOTER_ELEMENT_ID)?.content).toContain("test");
  });
});

describe("字节预算裁剪", () => {
  const big = (rows: PanelRow[]): RenderState => ({
    answer: "答".repeat(20_000),
    panelRows: rows,
    panelTitle: "",
  });

  it("先裁 interim 行，再裁历史 thinking 轮，最后截 answer", () => {
    const rows: PanelRow[] = [
      { kind: "interim", text: "第一行播报" },
      { kind: "thinking", text: "旧轮", roundIndex: 1 },
      { kind: "thinking", text: "当前轮", roundIndex: 2 },
    ];
    const out = trimToBudget(big(rows), DEFAULT_THEME);
    expect(out.state.panelRows.some((r) => r.kind === "interim")).toBe(false);
    expect(out.state.panelRows.some((r) => r.kind === "thinking" && r.roundIndex === 1)).toBe(false);
    // 当前轮保留
    expect(out.state.panelRows.some((r) => r.kind === "thinking" && r.roundIndex === 2)).toBe(true);
    expect(out.report.trimmedInterim).toBe(1);
    expect(out.report.trimmedThinkingRounds).toBe(1);
    expect(out.report.answerTruncated).toBe(true);
    expect(out.report.bytes).toBeLessThanOrEqual(CARD_BYTE_BUDGET);
  });

  it("小卡不裁剪", () => {
    const out = trimToBudget({ answer: "短", panelRows: [], panelTitle: "" }, DEFAULT_THEME);
    expect(out.report.answerTruncated).toBe(false);
  });
});

describe("markdown 卫生化", () => {
  it("默认剥 <at>，显式放开则保留", () => {
    expect(sanitizeMarkdown("你好 <at id=all></at>大家")).not.toContain("<at");
    expect(sanitizeMarkdown("<at id=all></at>", { allowAtUsers: true })).toContain("<at");
  });

  const at = '<at id=all></at><at user_id="ou_x">user</at><AT id=all/>';
  const rows: PanelRow[] = [
    { kind: "thinking", text: `保留${at}` },
    { kind: "interim", text: `保留${at}` },
    { kind: "notice", text: `保留${at}` },
    { kind: "tool", toolName: "terminal", toolDetail: `保留${at}` },
    { kind: "file", filePath: `保留${at}` },
    { kind: "plan", planSteps: [{ id: "1", title: `保留${at}`, status: "done" }] },
    { kind: "subagent", text: `保留${at}`, subagentStatus: at },
  ];
  it.each(rows)("面板 $kind 输出默认剥除 at", (row) => {
    const rendered = JSON.stringify(buildPanelRow(row, DEFAULT_THEME));
    expect(rendered).not.toMatch(/<at\b/i);
    expect(rendered).toContain("保留");
  });

  it("面板在截断前剥除 at，防止截出未闭合标签", () => {
    for (const kind of ["thinking", "tool"] as const) {
      const text = "x".repeat(190) + '<at user_id="ou_x">' + "y".repeat(600) + "</at>保留";
      const rendered = JSON.stringify(buildPanelRow({ kind, text, toolDetail: text }, DEFAULT_THEME));
      expect(rendered).not.toMatch(/<at\b/i);
      expect(rendered).toContain("保留");
    }
  });

  it("澄清标题、问题、选项和终态答案默认剥除 at，保留 markdown 转义", () => {
    const interaction = {
      id: "at-test", kind: "clarify" as const,
      title: `标题*${at}`, question: `问题*${at}`,
      options: [{ id: "0", label: `选项*${at}` }],
    };
    const pending = renderInteractionPending(interaction, DEFAULT_THEME);
    const elements = (pending.body as { elements: Record<string, unknown>[] }).elements;
    // plain_text 控件不解释 at；只检查 markdown 内容。
    for (const element of elements) {
      const text = element.text as { tag?: string; content?: string } | undefined;
      if (element.tag === "markdown" || text?.tag === "lark_md") {
        expect(String(element.content ?? text?.content)).not.toMatch(/<at\b/i);
        expect(String(element.content ?? text?.content)).toContain("\\*");
      }
    }
    for (const state of ["confirmed", "denied", "expired", "unauthorized"] as const) {
      const settled = renderInteractionSettled(interaction, state, DEFAULT_THEME, `回答*${at}`);
      expect(JSON.stringify(settled)).not.toMatch(/<at\b/i);
      expect(JSON.stringify(settled)).toContain("回答");
    }
  });

  it("表格超限降级为代码块（保内容）", () => {
    const table = "| a | b |\n|---|---|\n| 1 | 2 |\n";
    const out = sanitizeMarkdown(table.repeat(4), { maxTables: 2 });
    expect(out).toContain("```");
  });
});

describe("交互卡", () => {
  it("审批卡：允许/拒绝两个顶层 button + 命令原文", () => {
    const card = renderInteractionPending(
      { id: "r1", kind: "approval", question: "允许执行吗？", detail: "rm -rf build" },
      DEFAULT_THEME,
    );
    const elements = ((card.body as { elements: Record<string, unknown>[] }).elements ?? []);
    const buttons = elements.filter((e) => e.tag === "button");
    expect(buttons.length).toBe(2);
    expect(JSON.stringify(card)).toContain("rm -rf build");
  });

  it("澄清卡：选项按钮 + 输入框", () => {
    const card = renderInteractionPending(
      { id: "r2", kind: "clarify", question: "选哪个？", options: [{ id: "0", label: "甲" }, { id: "1", label: "乙" }] },
      DEFAULT_THEME,
    );
    const tags = ((card.body as { elements: Record<string, unknown>[] }).elements ?? []).map((e) => e.tag);
    expect(tags).toContain("button");
    expect(tags).toContain("input");
  });

  it("终态卡零可交互控件", () => {
    const card = renderInteractionSettled({ id: "r3", kind: "clarify", question: "q" }, "confirmed", DEFAULT_THEME, "乙");
    const tags = ((card.body as { elements: Record<string, unknown>[] }).elements ?? []).map((e) => e.tag);
    expect(tags).not.toContain("button");
    expect(JSON.stringify(card)).toContain("Confirmed");
    expect(JSON.stringify(card)).toContain("乙");
    const elements = (card.body as { elements: Record<string, unknown>[] }).elements;
    expect(elements[1]).toMatchObject({ text: { i18n_content: { zh_cn: "已选择：乙", zh_tw: "已选择：乙" } } });
    expect(elements[2]).toMatchObject({ text: { i18n_content: { zh_cn: "已确认", zh_tw: "已确认" } } });
  });
});

describe("deliver 静态卡与元素上限", () => {
  it("空正文有占位，不会投出只有标题的空卡", () => {
    const card = renderDeliverCard("   ", DEFAULT_THEME, { title: "任务完成" });
    expect(JSON.stringify(card)).toContain("no content");
  });

  it("job_id 溯源行保留", () => {
    const card = renderDeliverCard("索引完成", DEFAULT_THEME, { jobId: "967430ee4ab2" });
    expect(JSON.stringify(card)).toContain("967430ee4ab2");
  });

  it("元素超过 200 折叠尾部", () => {
    const elements = Array.from({ length: 250 }, (_, i) => ({ tag: "div", text: { tag: "lark_md", content: `${i}` } }));
    const card = cardShell(elements);
    expect(((card.body as { elements: unknown[] }).elements ?? []).length).toBeLessThanOrEqual(200);
  });

  it("字节测量按 UTF-8", () => {
    expect(measureCardBytes({ a: "中" })).toBeGreaterThan(10);
  });
});
