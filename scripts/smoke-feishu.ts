/**
 * 真飞书冒烟（L3）— 用真实凭证打真实端点，逐项 PASS / FAIL。
 *
 * 通过真实引擎与传输验证：建卡 → 发表 → 三帧打字机 → 面板全量更新 →
 * answer.final → engine.seal()（终值 / 关闭 / 300309 探测与未确认重试）。
 * 另保留原生文本兜底与可选 reply 锚定验证。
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

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { StreamingEngine } from "../src/engine/engine.js";
import type { Ack, OutboundEventName } from "../src/protocol/types.js";
import { renderInitialCard } from "../src/render/streaming.js";
import { DEFAULT_THEME } from "../src/render/theme.js";
import { FeishuTransport } from "../src/transport/client.js";

interface Step {
  name: string;
  ok: boolean;
  detail: string;
}

function fatal(message: string): never {
  console.error(`\n✗ ${message}`);
  process.exit(2);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

/** 可注入真实/测试传输；导入模块不会发卡。 */
export async function runSmoke(
  transport: FeishuTransport,
  chatId: string,
  intervalMs: number,
  anchor = "",
): Promise<Step[]> {
  const steps: Step[] = [];
  const record = (name: string, ok: boolean, detail = ""): void => {
    steps.push({ name, ok, detail });
    console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  };
  // 关闭澄清窗口：answer.final 的 Ack 必须等到 seal 的关闭探测/重试结束。
  const engine = new StreamingEngine(transport, { settings: { clarifyWindowSec: 0 } });
  const turnId = `l3-smoke-${randomUUID()}`;
  let frame = 0;
  const submit = (event: OutboundEventName, payload: Record<string, unknown> = {}): Promise<Ack> =>
    engine.submit({ v: 2, event, frame_id: `${turnId}-${++frame}`, chat_id: chatId, turn_id: turnId, payload });
  const requireConsumed = (ack: Ack): void => {
    // consumed + seal_close_unconfirmed 表示答案已送达，但不能声称定稿成功。
    if (ack.verdict !== "consumed" || ack.detail) {
      throw new Error(`${ack.verdict}: ${ack.detail ?? "unexpected_ack"}`);
    }
  };
  const step = async (name: string, action: () => Promise<string>): Promise<boolean> => {
    try {
      record(name, true, await action());
      return true;
    } catch (err) {
      record(name, false, FeishuTransport.describe(err));
      return false;
    }
  };

  try {
    // 1–2. 由引擎建回合、建卡并发表；不另建一张脱离引擎状态的卡。
    const created = await step("turn.start(create + send)", async () => {
      const ack = await submit("turn.start", { title: "L3 smoke" });
      requireConsumed(ack);
      if (!ack.message_id) throw new Error("turn.start: missing message_id");
      return `message_id=${ack.message_id}`;
    });
    if (!created) return steps;

    // 3. 每帧等待 Ack，确保三帧各自写出；序号与额外节流由引擎维护。
    const chunks = ["真飞书冒烟：", "打字机通道逐帧写入，", "这一行是第三帧。"];
    let streamed = "";
    for (const [i, chunk] of chunks.entries()) {
      streamed += chunk;
      await step(`stream_element #${i + 1}`, async () => {
        requireConsumed(await submit("answer.delta", { delta: chunk }));
        return `${Buffer.byteLength(streamed)}B`;
      });
      if (i < chunks.length - 1) await sleep(intervalMs);
    }

    // 4. 同批喂面板与 usage，触发引擎的 full update，保留正文与页脚统计。
    await step("cardkit_update(full)", async () => {
      await sleep(intervalMs);
      const acks = await Promise.all([
        submit("tool.end", { tool: "terminal", output_preview: "ls -la", duration_ms: 1234 }),
        submit("thinking.delta", { text: "检查一下目录结构" }),
        submit("thinking.round.end", { round: 1 }),
        submit("plan.updated", { steps: [{ id: "1", title: "读取仓库", status: "done" }] }),
        submit("usage", { input_tokens: 120, output_tokens: 64 }),
      ]);
      for (const ack of acks) requireConsumed(ack);
      return "engine panel + answer + usage";
    });

    // 5. 唯一定稿入口；seal 内部执行终值、关闭、300309 探测与未确认重试。
    await step("close_streaming(sealed)", async () => {
      await sleep(intervalMs);
      requireConsumed(await submit("answer.final", { text: `${streamed}\n\n定稿。`, model: "l3-smoke" }));
      return "engine.seal verified=streaming_closed";
    });
  } finally {
    await engine.close();
  }

  // 6. 原生文本（降级红线最后一跳）
  await step("send_text(fallback)", async () => {
    const textId = await transport.sendText(chatId, "真飞书冒烟：原生文本兜底通道（降级时用户最终看到的就是它）。");
    if (!textId) throw new Error("send_text: missing message_id");
    return `message_id=${textId}`;
  });

  // 7. 可选 reply 锚定仍直接调用传输，避免引擎的死锚点降级掩盖验证失败。
  if (anchor) {
    await step("reply_card(anchor)", async () => {
      const replyCard = await transport.cardkitCreate(renderInitialCard(DEFAULT_THEME));
      const replyId = await transport.replyCardById(anchor, replyCard);
      if (!replyId) throw new Error("reply_card: missing message_id");
      return `message_id=${replyId}`;
    });
  } else {
    record("reply_card(anchor)", true, "skipped（未设 FEISHU_ANCHOR_MESSAGE_ID）");
  }
  return steps;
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

  const configuredInterval = Number(env("LSP_SMOKE_INTERVAL_MS") || 600);
  const intervalMs = Number.isFinite(configuredInterval) ? Math.max(450, configuredInterval) : 600;
  const transport = new FeishuTransport({
    appId,
    appSecret,
    domain: env("FEISHU_DOMAIN") || undefined,
  });
  console.log(`→ app=${appId.slice(0, 8)}… chat=${chatId} 帧间隔=${intervalMs}ms\n`);

  const started = Date.now();
  const steps = await runSmoke(transport, chatId, intervalMs, env("FEISHU_ANCHOR_MESSAGE_ID"));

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((err: unknown) => {
    fatal(err instanceof Error ? err.stack ?? err.message : String(err));
  });
}
