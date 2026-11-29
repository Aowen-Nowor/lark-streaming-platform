/**
 * SessionRouter — chat ↔ runtime 绑定、平台命令、入站分发（04-session）。
 *
 * 这里是唯一知道「哪个 agent」的地方：chat 绑定一个 runtime 名字，未绑定则用
 * 默认；`/agent` 可切换。engine/render 完全不感知 agent。
 */

import { InboundIntent, type InboundEnvelope, type OutboundEnvelope } from "../protocol/types.js";
import type { StreamingEngine } from "../engine/engine.js";
import type { AgentRuntime } from "../runtime/types.js";

export interface RouterOptions {
  engine: StreamingEngine;
  runtimes: Map<string, AgentRuntime>;
  defaultRuntime: string;
  now?: () => number;
  log?: Pick<Console, "info" | "warn" | "error">;
}

export class SessionRouter {
  private readonly engine: StreamingEngine;
  private readonly runtimes: Map<string, AgentRuntime>;
  private readonly defaultRuntime: string;
  private readonly now: () => number;
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private readonly bindings = new Map<string, string>();

  constructor(opts: RouterOptions) {
    this.engine = opts.engine;
    this.runtimes = opts.runtimes;
    this.defaultRuntime = opts.defaultRuntime;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? console;
    if (!this.runtimes.has(this.defaultRuntime)) {
      throw new Error(`router: default runtime ${this.defaultRuntime} is not registered`);
    }
  }

  runtimeFor(chatId: string): AgentRuntime {
    const name = this.bindings.get(chatId) ?? this.defaultRuntime;
    const runtime = this.runtimes.get(name);
    if (!runtime) throw new Error(`router: runtime ${name} is not registered`);
    return runtime;
  }

  /** 入站分发：平台命令就地处理，其余交给绑定 runtime */
  async handleInbound(env: InboundEnvelope): Promise<void> {
    if (env.intent === InboundIntent.USER_COMMAND) {
      await this.handleCommand(env);
      return;
    }
    if (env.intent === InboundIntent.USER_INTERRUPT) {
      const runtime = this.runtimeFor(env.chat_id);
      if (!runtime.capabilities().interrupt) {
        await this.notice(env.chat_id, "这个 agent 不支持中断");
        return;
      }
      await runtime.interrupt(env.chat_id);
      return;
    }
    if (env.intent === InboundIntent.USER_STEER) {
      const runtime = this.runtimeFor(env.chat_id);
      if (!runtime.capabilities().steer) {
        // 降级：不支持的 runtime 把追加输入当成下一轮输入
        await runtime.send({ ...env, intent: InboundIntent.USER_MESSAGE });
        return;
      }
      await runtime.steer(env.chat_id, env.text ?? "");
      return;
    }
    await this.runtimeFor(env.chat_id).send(env);
  }

  /** 交互回答（卡片按钮 / 输入框）→ runtime，然后让引擎收口卡片 */
  async handleInteractionResponse(requestId: string, resolution: { choice?: string; text?: string }): Promise<boolean> {
    const located = this.engine.resolveInteraction(requestId);
    if (!located) {
      // 过期/已答：一次性写 expired 卡（不重试风暴）
      await this.engine.expireInteraction(requestId);
      return false;
    }
    const env: OutboundEnvelope = {
      v: 2,
      event: "interaction.resolved",
      frame_id: `ir_${requestId}`,
      chat_id: located.chatId,
      turn_id: located.turnId,
      ts: this.now(),
      payload: { request_id: requestId, choice: resolution.choice, text: resolution.text },
    };
    try {
      await this.runtimeFor(located.chatId).respondInteraction(requestId, resolution);
      await this.engine.submit(env);
      return true;
    } catch (err) {
      this.log.warn(`[router] interaction response failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private async handleCommand(env: InboundEnvelope): Promise<void> {
    const name = env.command?.name ?? "";
    const args = (env.command?.args ?? "").trim();
    switch (name) {
      case "stop": {
        const runtime = this.runtimeFor(env.chat_id);
        if (!runtime.capabilities().interrupt) {
          await this.notice(env.chat_id, "这个 agent 不支持中断");
          return;
        }
        await runtime.interrupt(env.chat_id);
        return;
      }
      case "agent": {
        if (!args) {
          await this.notice(env.chat_id, `当前 agent: ${this.bindings.get(env.chat_id) ?? this.defaultRuntime}`);
          return;
        }
        if (!this.runtimes.has(args)) {
          await this.notice(env.chat_id, `未知 agent: ${args}`);
          return;
        }
        this.bindings.set(env.chat_id, args);
        await this.notice(env.chat_id, `已切换到 ${args}`);
        return;
      }
      case "new": {
        this.bindings.delete(env.chat_id);
        await this.notice(env.chat_id, "已重置会话绑定");
        return;
      }
      default:
        // 非平台命令原样交给 agent（它有 /help 之类的自有命令）
        await this.runtimeFor(env.chat_id).send({ ...env, intent: InboundIntent.USER_MESSAGE, text: `/${name} ${args}`.trim() });
    }
  }

  /** 平台自己的提示：走 deliver 旁路卡，不影响任何回合状态 */
  private async notice(chatId: string, text: string): Promise<void> {
    await this.engine.submit({
      v: 2,
      event: "deliver",
      frame_id: `n_${Math.random().toString(36).slice(2, 10)}`,
      chat_id: chatId,
      ts: this.now(),
      payload: { text },
    });
  }
}
