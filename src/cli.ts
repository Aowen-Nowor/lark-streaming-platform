/**
 * 入口：装配 transport / engine / router / edge，跑常驻进程。
 *
 * 环境变量（.env 或 shell）：
 *   FEISHU_APP_ID / FEISHU_APP_SECRET            必需（app 凭证；只用来建卡与收事件）
 *   FEISHU_DOMAIN=feishu|lark
 *   FEISHU_VERIFICATION_TOKEN / FEISHU_ENCRYPT_KEY  卡片回调验签（缺 token → 回调端点 503）
 *   LSP_AGENT=codex|dsh|hermes                   默认 runtime
 *   LSP_CALLBACK_PORT=7810                       卡片回调端口
 *   LSP_PANEL_DEFAULT_EXPANDED=0|1               面板默认折叠（默认 0）
 *   LSP_LOG_LEVEL=info|warn|error
 *   LSP_CODEX_CWD / LSP_DSH_CWD                  子进程工作目录
 */

import { StreamingEngine } from "./engine/engine.js";
import { FeishuEdge } from "./feishu/edge.js";
import { FeishuTransport } from "./transport/client.js";
import { CodexRuntime, DshRuntime, HermesRuntime, type AgentRuntime, type RuntimeContext } from "./runtime/index.js";
import { SessionRouter } from "./session/router.js";
import { createSafeRuntimeEmit, FallbackTextAggregator } from "./runtime/fallback.js";

function env(key: string, fallback = ""): string {
  return process.env[key]?.trim() || fallback;
}

async function main(): Promise<void> {
  const appId = env("FEISHU_APP_ID");
  const appSecret = env("FEISHU_APP_SECRET");
  if (!appId || !appSecret) {
    console.error("[cli] FEISHU_APP_ID / FEISHU_APP_SECRET are required");
    process.exit(2);
  }

  let turnSeq = 0;
  const now = (): number => Date.now() / 1000;
  const runtimes = new Map<string, AgentRuntime>();
  let engineRef: StreamingEngine | null = null;
  let fallback: FallbackTextAggregator;

  const makeCtx = (name: string): RuntimeContext => ({
    emit: createSafeRuntimeEmit({
      runtimeName: name,
      submit: async (event) => engineRef
        ? engineRef.submit(event)
        : { frame_id: event.frame_id, verdict: "degraded", detail: "engine_unavailable" },
      get fallback() {
        return fallback;
      },
      logger: console,
    }),
    newTurnId: () => `t_${Date.now().toString(36)}_${(turnSeq += 1)}`,
    now,
    log: console,
  });

  const transport = new FeishuTransport({
    appId,
    appSecret,
    domain: env("FEISHU_DOMAIN", "feishu"),
    verificationToken: env("FEISHU_VERIFICATION_TOKEN"),
    encryptKey: env("FEISHU_ENCRYPT_KEY"),
  });
  fallback = new FallbackTextAggregator(transport, console, 300, (chatId, turnId) =>
    engineRef?.presentation(chatId, turnId) ?? { text: "", pending: false });

  const engine = new StreamingEngine(transport, {
    settings: { panelDefaultExpanded: env("LSP_PANEL_DEFAULT_EXPANDED", "0") === "1" },
    onLifecycle: (ev) => console.info(`[lifecycle] ${ev.type} ${ev.detail ?? ""}`),
  });
  engineRef = engine;

  runtimes.set("codex", new CodexRuntime(makeCtx("codex"), { cwd: env("LSP_CODEX_CWD") || undefined }));
  runtimes.set("dsh", new DshRuntime(makeCtx("dsh"), { cwd: env("LSP_DSH_CWD") || undefined }));
  const hermesUrl = env("LSP_HERMES_URL");
  if (hermesUrl) runtimes.set("hermes", new HermesRuntime(makeCtx("hermes"), { url: hermesUrl }));

  const wanted = env("LSP_AGENT", "codex");
  const defaultRuntime = runtimes.has(wanted) ? wanted : "codex";
  if (defaultRuntime !== wanted) {
    console.warn(`[cli] LSP_AGENT=${wanted} is not available (missing config?) — using codex`);
  }
  const router = new SessionRouter({ engine, runtimes, defaultRuntime });

  const edge = new FeishuEdge({
    appId,
    appSecret,
    domain: env("FEISHU_DOMAIN", "feishu"),
    verificationToken: env("FEISHU_VERIFICATION_TOKEN"),
    encryptKey: env("FEISHU_ENCRYPT_KEY"),
    callbackPort: Number(env("LSP_CALLBACK_PORT", "7810")),
    onInbound: async (envIn) => router.handleInbound(envIn),
    onInteraction: async (requestId, resolution) => router.handleInteractionResponse(requestId, resolution),
    onControl: async (chatId, control, senderId) => {
      console.info(
        `[cli] control dispatch ts=${new Date().toISOString()} chat=${chatId} ` +
        `control=${control} operator=${senderId ?? "<missing>"}`,
      );
      if (control === "stop") {
        try {
          await router.handleInbound({
            v: 2,
            intent: "user.interrupt",
            frame_id: `ctl_${Date.now()}`,
            chat_id: chatId,
          });
          console.info(`[cli] interrupt result=success ts=${new Date().toISOString()} chat=${chatId}`);
        } catch (err) {
          console.error(`[cli] interrupt result=error ts=${new Date().toISOString()} chat=${chatId}: ${String(err)}`);
          throw err;
        }
      }
    },
  });

  await edge.startLongConnection();
  await edge.startCallbacks();

  const shutdown = async (signal: string): Promise<void> => {
    console.info(`[cli] ${signal} received — shutting down`);
    await edge.close();
    for (const runtime of runtimes.values()) {
      try {
        await runtime.close();
      } catch {
        /* 尽力而为 */
      }
    }
    await engine.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  console.info(`[cli] ready — default agent=${defaultRuntime}, runtimes=${[...runtimes.keys()].join(",")}`);
}

main().catch((err: unknown) => {
  console.error("[cli] fatal:", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
