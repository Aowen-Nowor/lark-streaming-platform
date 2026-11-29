/**
 * 真飞书冒烟（L3）— 用真实凭证打真实端点，逐项 PASS / FAIL。
 *
 * 只覆盖「传输 + 渲染」这条最危险的链路（R1 的范围）：建卡 → 发表 →
 * 打字机 → 全量更新 → 关流式定稿 → 原生文本兜底。引擎语义（状态机 /
 * 竞态守卫 / 交互）由假传输的单测覆盖，这里验证的是**真实端点真的这么
 * 表现**——200850 / 300317 / 200937 / 27000 字节预算这些怪癖只有在真环境
 * 才能确认。
 *
 * 用法：
 *   export FEISHU_APP_ID=cli_xxx FEISHU_APP_SECRET=xxx FEISHU_CHAT_ID=oc_xxx
 *   npm run smoke
 *
 * 可选：
 *   FEISHU_DOMAIN=lark                    # Lark 国际站点
 *   FEISHU_ANCHOR_MESSAGE_ID=om_xxx       # 额外验证 reply 锚定
 *   LSP_SMOKE_INTERVAL_MS=600             # 流式帧间隔（下限 450，防卡级频控）
 */

import { ANSWER_ELEMENT_ID } from "../src/render/elements.js";
import { emptyState, type FooterStats, type RenderState } from "../src/render/state.js";
import { renderFullCard, renderInitialCard, renderSealedCard } from "../src/render/streaming.js";
import { DEFAULT_THEME } from "../src/render/theme.js";
import { FeishuTransport } from "../src/transport/client.js";

interface Step {
  name: string;
  ok: boolean;
  detail: string;
}

const steps: Step[] = [];

function record(name: string, ok: boolean, detail = ""): void {
  steps.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function fatal(message: string): never {
  console.error(`\n✗ ${message}`);
  process.exit(2);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function stateWith(answer: string, footer?: FooterStats): RenderState {
  const base = emptyState();
  const state: RenderState = {
    ...base,
    answer,
    panelTitle: "L3 smoke",
    panelRows: [
      { kind: "tool", toolName: "terminal", toolDetail: "ls -la", pending: false, durationMs: 1234 },
      { kind: "thinking", text: "检查一下目录结构", roundIndex: 1, roundFinalized: true },
      { kind: "plan", planSteps: [{ id: "1", title: "读取仓库", status: "done" }] },
    ],
  };
  return footer ? { ...state, footer } : state;
}

async function main(): Promise<void> {
  if (env("FEISHU_E2E_REAL") !== "1") {
    fatal("请显式设置 FEISHU_E2E_REAL=1 —— 本脚本会往真实群里发卡片，不默认执行。");
  }
  const appId = env("FEISHU_APP_ID");
  const appSecret = env("FEISHU_APP_SECRET");
  const chatId = env("FEISHU_CHAT_ID");
  if (!appId || !appSecret) fatal("缺少 FEISHU_APP_ID / FEISHU_APP_SECRET");
  if (!chatId) fatal("缺少 FEISHU_CHAT_ID（机器人必须在群里）");

  const intervalMs = Math.max(450, Number(env("LSP_SMOKE_INTERVAL_MS") || 600));
  const transport = new FeishuTransport({
    appId,
    appSecret,
    domain: env("FEISHU_DOMAIN") || undefined,
  });
  console.log(`→ app=${appId.slice(0, 8)}… chat=${chatId} 帧间隔=${intervalMs}ms\n`);

  // 1. 建卡
  const started = Date.now();
  let cardId = "";
  try {
    cardId = await transport.cardkitCreate(renderInitialCard(DEFAULT_THEME));
    record("cardkit_create", Boolean(cardId), `card_id=${cardId}`);
  } catch (err) {
    record("cardkit_create", false, FeishuTransport.describe(err));
    process.exit(1);
  }

  // 2. 发表到群
  let messageId = "";
  try {
    messageId = await transport.sendCardByIdToChat(chatId, cardId);
    record("send_card_to_chat", Boolean(messageId), `message_id=${messageId}`);
  } catch (err) {
    record("send_card_to_chat", false, FeishuTransport.describe(err));
    process.exit(1);
  }

  // 3. 打字机（三帧；间隔守住卡级频控）
  let seq = 0;
  const chunks = ["真飞书冒烟：", "打字机通道逐帧写入，", "这一行是第三帧。"];
  let streamed = "";
  for (const [i, chunk] of chunks.entries()) {
    streamed += chunk;
    seq += 1;
    try {
      await transport.cardkitStreamElement(cardId, ANSWER_ELEMENT_ID, streamed, seq);
      record(`stream_element #${i + 1}`, true, `${Buffer.byteLength(streamed)}B seq=${seq}`);
    } catch (err) {
      record(`stream_element #${i + 1}`, false, FeishuTransport.describe(err));
    }
    if (i < chunks.length - 1) await sleep(intervalMs);
  }

  // 4. 全量更新（面板 + 正文）
  try {
    await sleep(intervalMs);
    seq += 1;
    const full = renderFullCard(stateWith(streamed), DEFAULT_THEME);
    await transport.cardkitUpdate(cardId, full, seq);
    record("cardkit_update(full)", true, `${transport.cardBytes(full)}B seq=${seq}`);
  } catch (err) {
    record("cardkit_update(full)", false, FeishuTransport.describe(err));
  }

  // 5. 定稿全量写回（关流式 + 页脚）
  try {
    await sleep(intervalMs);
    seq += 1;
    const footer: FooterStats = {
      durationMs: Date.now() - started,
      model: "l3-smoke",
      contextUsed: 1024,
      contextMax: 200_000,
      usage: { inputTokens: 120, outputTokens: 64 },
    };
    const sealed = renderSealedCard(stateWith(`${streamed}\n\n定稿。`, footer), DEFAULT_THEME);
    await transport.cardkitCloseStreaming(cardId, sealed, seq);
    record("close_streaming(sealed)", true, `${transport.cardBytes(sealed)}B seq=${seq}`);
  } catch (err) {
    record("close_streaming(sealed)", false, FeishuTransport.describe(err));
  }

  // 6. 原生文本（降级红线最后一跳）
  try {
    const textId = await transport.sendText(chatId, "真飞书冒烟：原生文本兜底通道（降级时用户最终看到的就是它）。");
    record("send_text(fallback)", Boolean(textId), `message_id=${textId}`);
  } catch (err) {
    record("send_text(fallback)", false, FeishuTransport.describe(err));
  }

  // 7. 可选：reply 锚定
  const anchor = env("FEISHU_ANCHOR_MESSAGE_ID");
  if (anchor) {
    try {
      const replyCard = await transport.cardkitCreate(renderInitialCard(DEFAULT_THEME));
      const replyId = await transport.replyCardById(anchor, replyCard);
      record("reply_card(anchor)", Boolean(replyId), `message_id=${replyId}`);
    } catch (err) {
      record("reply_card(anchor)", false, FeishuTransport.describe(err));
    }
  } else {
    record("reply_card(anchor)", true, "skipped（未设 FEISHU_ANCHOR_MESSAGE_ID）");
  }

  // 汇总
  const failed = steps.filter((s) => !s.ok);
  console.log("\n── 调用计数 ──");
  for (const [op, n] of Object.entries(transport.counts)) console.log(`  ${op}: ${n}`);
  console.log(
    `\n${failed.length === 0 ? "✓ 全部通过" : `✗ ${failed.length} 项失败`}` +
      `（${steps.length - failed.length}/${steps.length}）  耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
  if (failed.length > 0) {
    for (const s of failed) console.log(`  ✗ ${s.name}: ${s.detail}`);
    process.exit(1);
  }
}

void main().catch((err: unknown) => {
  fatal(err instanceof Error ? err.stack ?? err.message : String(err));
});
