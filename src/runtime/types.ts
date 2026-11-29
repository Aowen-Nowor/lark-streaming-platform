/**
 * Runtime 接口（03-runtimes）：核心只认这 7 个动词 + 能力声明。
 *
 * 核心对 agent 零感知：任何 agent 差异都收在这一层，engine/render/transport
 * 里不得出现 agent 名字分支。
 */

import type { Capabilities, InboundEnvelope, OutboundEnvelope } from "../protocol/types.js";

export interface RuntimeContext {
  /** runtime 产出的事件（已符合 LSEP/2 出站形状） */
  emit: (event: OutboundEnvelope) => Promise<void>;
  /** 平台命令（/stop /new /agent 等）由核心处理，runtime 只看用户输入 */
  newTurnId: () => string;
  now: () => number;
  log: Pick<Console, "info" | "warn" | "error">;
}

export interface AgentRuntime {
  readonly name: string;
  /** 能力声明：核心据此降级，缺什么少一行而不是报错 */
  capabilities(): Capabilities;
  /** 启动/复用会话（映射 agent 自己的 thread/session） */
  openSession(chatId: string, threadId?: string): Promise<void>;
  /** 投递用户输入（文本 + 附件引用） */
  send(input: InboundEnvelope): Promise<void>;
  /** 运行中追加（不支持 → 抛 UnsupportedCapability，核心降级为入队） */
  steer(chatId: string, text: string): Promise<void>;
  /** 中断当前回合 */
  interrupt(chatId: string): Promise<void>;
  /** 回答审批 / 提问 */
  respondInteraction(requestId: string, resolution: { choice?: string; text?: string }): Promise<void>;
  close(): Promise<void>;
}

export class UnsupportedCapability extends Error {
  constructor(what: string) {
    super(`runtime does not support ${what}`);
    this.name = "UnsupportedCapability";
  }
}

export abstract class BaseRuntime implements AgentRuntime {
  abstract readonly name: string;
  protected readonly ctx: RuntimeContext;

  constructor(ctx: RuntimeContext) {
    this.ctx = ctx;
  }

  abstract capabilities(): Capabilities;
  abstract openSession(chatId: string, threadId?: string): Promise<void>;
  abstract send(input: InboundEnvelope): Promise<void>;
  abstract close(): Promise<void>;

  async steer(_chatId: string, _text: string): Promise<void> {
    throw new UnsupportedCapability("steer");
  }

  async interrupt(_chatId: string): Promise<void> {
    throw new UnsupportedCapability("interrupt");
  }

  async respondInteraction(
    _requestId: string,
    _resolution: { choice?: string; text?: string },
  ): Promise<void> {
    throw new UnsupportedCapability("interaction");
  }
}
