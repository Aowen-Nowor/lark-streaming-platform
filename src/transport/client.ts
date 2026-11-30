/**
 * 飞书 CardKit / IM REST 客户端 — wire 形态与前代生产验证逐字段一致。
 *
 * 设计取舍（沿用 Python 版裁决）：用 raw REST 而不是官方 SDK 的高层封装，
 * 因为 300317 / 200850 / 200937 / 99991400 的处置需要完全掌控重试与 seq
 * 语义；官方 SDK 只用来收事件（长连接），见 src/feishu/edge.ts。
 */

import { randomUUID } from "node:crypto";

import { assertCardSize, measureCardBytes } from "./budget.js";
import {
  CODE,
  FeishuError,
  isCardSizeError,
  isElementNotFoundError,
  parseApiResponse,
  sanitizeMessage,
} from "./errors.js";
import { NetworkError, retryTransient, sleep, type RetryOptions } from "./retry.js";

export const FEISHU_BASE = "https://open.feishu.cn/open-apis";
export const LARK_BASE = "https://open.larksuite.com/open-apis";

export interface Credentials {
  appId: string;
  appSecret: string;
  /** 站点：feishu | lark | 完整域名 */
  domain?: string;
  /** 回调验签材料（feishu-callback 独立鉴权域） */
  verificationToken?: string;
  encryptKey?: string;
}

export interface TransportOptions {
  /** 注入 fetch（测试 mock 用；缺省全局 fetch） */
  fetch?: typeof fetch;
  retry?: RetryOptions;
  /** 注入时钟（token 过期判定） */
  now?: () => number;
  logger?: Pick<Console, "info">;
}

const ELEMENT_NOT_FOUND_RETRY_DELAYS = [0.2, 0.2, 0.2] as const;

function baseUrl(creds: Credentials): string {
  const domain = (creds.domain ?? "feishu").trim().toLowerCase();
  if (domain === "lark") return LARK_BASE;
  if (domain.startsWith("http")) return domain.replace(/\/+$/, "");
  return FEISHU_BASE;
}

interface TokenState {
  token: string;
  expiresAt: number;
}

export class FeishuTransport {
  private readonly creds: Credentials;
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly retryOpts: RetryOptions;
  private readonly now: () => number;
  private readonly log: Pick<Console, "info">;
  private token: TokenState | null = null;
  private tokenInFlight: Promise<string> | null = null;
  /** 观测面：各操作调用计数（e2e / 排障用） */
  readonly counts: Record<string, number> = {};

  constructor(creds: Credentials, opts: TransportOptions = {}) {
    if (!creds.appId || !creds.appSecret) {
      throw new Error("FeishuTransport: appId and appSecret are required");
    }
    this.creds = creds;
    this.base = baseUrl(creds);
    this.doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.retryOpts = opts.retry ?? {};
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.logger ?? console;
  }

  // ── token ──────────────────────────────────────────────────────────────

  private async tenantToken(): Promise<string> {
    const cached = this.token;
    if (cached && cached.expiresAt - 300_000 > this.now()) return cached.token;
    if (this.tokenInFlight) return this.tokenInFlight;
    this.tokenInFlight = this.fetchToken().finally(() => {
      this.tokenInFlight = null;
    });
    return this.tokenInFlight;
  }

  private async fetchToken(): Promise<string> {
    const data = (await this.rawRequest(
      "POST",
      "/auth/v3/tenant_access_token/internal",
      { app_id: this.creds.appId, app_secret: this.creds.appSecret },
      "token",
      false,
      "root",
    )) as { tenant_access_token?: string; expire?: number } | undefined;
    const token = data?.tenant_access_token;
    if (!token) throw new FeishuError("token: response missing tenant_access_token");
    const expireSec = typeof data?.expire === "number" ? data.expire : 7200;
    this.token = { token, expiresAt: this.now() + expireSec * 1000 };
    return token;
  }

  invalidateToken(): void {
    this.token = null;
  }

  // ── HTTP 基座 ───────────────────────────────────────────────────────────

  /** 每次实际 HTTP 尝试均可追踪；不记录请求正文或鉴权材料。 */
  private async rawRequest(
    method: string,
    path: string,
    body: unknown,
    operation: string,
    authorized = true,
    responseShape: "data" | "root" = "data",
  ): Promise<unknown> {
    const sequence = (body as { sequence?: number } | undefined)?.sequence;
    const observed = operation.startsWith("cardkit_") && sequence !== undefined;
    const cardId = path.split("/")[4] ?? "";
    const context = `[transport] op=${operation} card=${cardId.slice(0, 12)} seq=${sequence}`;
    if (observed) this.log.info(`${context} request`);
    try {
      const payload = await this.rawRequestOnce(method, path, body, operation, authorized, "root");
      if (observed) this.log.info(`${context} response=${sanitizeMessage(JSON.stringify(payload))}`);
      return responseShape === "root" ? payload : (payload as { data?: unknown }).data;
    } catch (err) {
      if (observed) this.log.info(`${context} error=${FeishuTransport.describe(err)}`);
      throw err;
    }
  }

  private async rawRequestOnce(
    method: string,
    path: string,
    body: unknown,
    operation: string,
    authorized = true,
    responseShape: "data" | "root" = "data",
  ): Promise<unknown> {
    const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
    if (authorized) headers.Authorization = `Bearer ${await this.tenantToken()}`;
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new NetworkError(`${operation}: network error`, err);
    }
    const text = await res.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = text;
    }
    this.counts[operation] = (this.counts[operation] ?? 0) + 1;
    const data = parseApiResponse(payload, operation, res.headers.get("x-tt-logid") ?? "", res.status, text);
    // token 端点的成功字段在顶层；仍先复用通用业务码校验。
    return responseShape === "root" ? payload : data;
  }

  /** 单次逻辑调用（不含自动重试；重试由 retryTransient 在外层做） */
  private async request(
    method: string,
    path: string,
    body: unknown,
    operation: string,
  ): Promise<unknown> {
    try {
      return await retryTransient(operation, () => this.rawRequest(method, path, body, operation), this.retryOpts);
    } catch (err) {
      // token 失效自愈：一次刷新后重试
      if (err instanceof FeishuError && (err.code === 99991663 || err.code === 99991661)) {
        this.invalidateToken();
        return retryTransient(operation, () => this.rawRequest(method, path, body, operation), this.retryOpts);
      }
      throw err;
    }
  }

  // ── CardKit ─────────────────────────────────────────────────────────────

  /** 创建实体卡；本地预算预检拦截注定 200860 的上传 */
  async cardkitCreate(card: unknown): Promise<string> {
    assertCardSize(card);
    const data = (await this.request(
      "POST",
      "/cardkit/v1/cards",
      { type: "card_json", data: JSON.stringify(card) },
      "cardkit_create",
    )) as { card_id?: string } | undefined;
    if (!data?.card_id) throw new FeishuError("cardkit_create: response missing card_id");
    return String(data.card_id);
  }

  /** 打字机通道：300313/300314（add 后未持久化竞态）固定 0.2s ×3 */
  async cardkitStreamElement(cardId: string, elementId: string, content: string, sequence = 0): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await retryTransient(
          "cardkit_stream_element",
          () =>
            this.rawRequest(
              "PUT",
              `/cardkit/v1/cards/${cardId}/elements/${elementId}/content`,
              { content, sequence },
              "cardkit_stream_element",
            ),
          this.retryOpts,
        );
        return;
      } catch (err) {
        if (!isElementNotFoundError(err) || attempt >= ELEMENT_NOT_FOUND_RETRY_DELAYS.length) throw err;
        const delay = ELEMENT_NOT_FOUND_RETRY_DELAYS[attempt] ?? 0.2;
        console.info(`[stream_element] element-not-found retry card=${cardId.slice(0, 12)} attempt=${attempt + 1}`);
        await (this.retryOpts.delay ?? sleep)(delay * 1000);
      }
    }
  }

  /** 全量更新（定稿 / 关闭流式 / 重开流式都走这条，settings 端点实测 404） */
  async cardkitUpdate(cardId: string, card: unknown, sequence = 0): Promise<void> {
    await this.updateCard(cardId, card, sequence, "cardkit_update");
  }

  private async updateCard(cardId: string, card: unknown, sequence: number, operation: string): Promise<void> {
    try {
      assertCardSize(card);
    } catch (err) {
      this.log.info(`[transport] op=${operation} card=${cardId.slice(0, 12)} seq=${sequence} error=${FeishuTransport.describe(err)}`);
      throw err;
    }
    await this.request(
      "PUT",
      `/cardkit/v1/cards/${cardId}`,
      { card: { type: "card_json", data: JSON.stringify(card) }, sequence },
      operation,
    );
  }

  async cardkitCloseStreaming(cardId: string, card: unknown, sequence = 0): Promise<void> {
    await this.cardkitUpdate(cardId, card, sequence);
  }

  async cardkitReopenStreaming(cardId: string, card: unknown, sequence = 0): Promise<void> {
    await this.updateCard(cardId, card, sequence, "cardkit_reopen_streaming");
  }

  /**
   * CardKit 无已知读回接口：用相同终值探测，仅 300309 能证实关闭。
   * 此调用绝不走 seq 自愈或 reopen；成功反而说明仍可流式写入。
   */
  async cardkitVerifyClosed(cardId: string, elementId: string, content: string, sequence: number): Promise<boolean> {
    try {
      await this.request(
        "PUT",
        `/cardkit/v1/cards/${cardId}/elements/${elementId}/content`,
        { content, sequence },
        "cardkit_verify_closed",
      );
      return false;
    } catch (err) {
      if (err instanceof FeishuError && err.code === CODE.STREAMING_CLOSED) return true;
      throw err;
    }
  }

  // ── IM ──────────────────────────────────────────────────────────────────
  // 幂等键在逻辑投递入口生成一次；request 的重试与 token 刷新复用同一 URL/body。

  private static cardContent(cardId: string): string {
    return JSON.stringify({ type: "card", data: { card_id: cardId } });
  }

  async sendCardByIdToChat(chatId: string, cardId: string): Promise<string> {
    const data = (await this.request(
      "POST",
      `/im/v1/messages?receive_id_type=chat_id&uuid=${randomUUID()}`,
      { receive_id: chatId, msg_type: "interactive", content: FeishuTransport.cardContent(cardId) },
      "send_card",
    )) as { message_id?: string } | undefined;
    if (!data?.message_id) throw new FeishuError("send_card: response missing message_id");
    return String(data.message_id);
  }

  async replyCardById(messageId: string, cardId: string): Promise<string> {
    const data = (await this.request(
      "POST",
      `/im/v1/messages/${messageId}/reply`,
      { msg_type: "interactive", content: FeishuTransport.cardContent(cardId), uuid: randomUUID() },
      "reply_card",
    )) as { message_id?: string } | undefined;
    if (!data?.message_id) throw new FeishuError("reply_card: response missing message_id");
    return String(data.message_id);
  }

  /** 回合外静态卡（deliver）：直接建卡 + 发表 */
  async deliverCard(chatId: string, card: unknown): Promise<string> {
    const cardId = await this.cardkitCreate(card);
    return this.sendCardByIdToChat(chatId, cardId);
  }

  /** 降级回退用：原生文本（消息永不丢的最后一跳） */
  async sendText(chatId: string, text: string): Promise<string> {
    const data = (await this.request(
      "POST",
      `/im/v1/messages?receive_id_type=chat_id&uuid=${randomUUID()}`,
      { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
      "send_text",
    )) as { message_id?: string } | undefined;
    if (!data?.message_id) throw new FeishuError("send_text: response missing message_id");
    return String(data.message_id);
  }

  /** 观测面：单卡字节数（确认裁剪发生的位置） */
  cardBytes(card: unknown): number {
    return measureCardBytes(card);
  }

  /** 卡级频控判定（供 runtime/engine 诊断用） */
  static isCardRateLimit(err: unknown): boolean {
    return err instanceof FeishuError && err.code === CODE.CARD_RATE_LIMIT;
  }

  static isSizeError(err: unknown): boolean {
    return isCardSizeError(err);
  }

  static describe(err: unknown): string {
    if (err instanceof FeishuError) return sanitizeMessage(`${err.code}: ${err.message}`);
    return sanitizeMessage(err instanceof Error ? err.message : String(err));
  }
}
