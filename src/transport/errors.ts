/**
 * 飞书错误分类 — 前代生产知识（04-knowledge-freeze §1 / Q1–Q10）原样迁移。
 *
 * 红线：错误码语义全部来自生产实证，**禁止凭记忆新增或改写**。新增码必须
 * 同步 `docs/design/04-knowledge-freeze.md` 与测试用例（阶段门禁）。
 */

export const CODE = {
  /** 卡片内容创建失败（通用码，真实原因看消息里的 `ErrCode:` 子码） */
  CONTENT_FAILED: 230099,
  /** 230099 的子码：元素数量超限 */
  ELEMENT_LIMIT: 11310,
  /** 直报的元素数量超限（update / batch_update 通道） */
  ELEMENT_LIMIT_DIRECT: 300305,
  /** Schema 非法；也可能是 `not find elementID` 的另一种包装 */
  SCHEMA_ERROR: 300315,
  STREAMING_CLOSED: 300309,
  /** sequence 冲突（可自愈，见 seq.ts） */
  SEQ_CONFLICT: 300317,
  /** 流式会话超时（官方 ~10min 寿命） */
  STREAMING_TIMEOUT: 200850,
  /** 卡片体积超限：确定性拒收，重试无意义 */
  CARD_SIZE: 200860,
  /** 卡级频控（2026-11-20 真火实测：并发同元素竞速触发），与 99991400 分道 */
  CARD_RATE_LIMIT: 200937,
  ELEMENT_NOT_FOUND: 300313,
  ELEMENT_NOT_FOUND_ALT: 300314,
  MSG_NOT_FOUND: 1000023,
  REPLY_ANCHOR_INVALID: 99992354,
  MSG_RECALLED: 230011,
  MSG_DELETED: 231003,
  /** per-API 频率限制（HTTP 400 承载） */
  RATE_LIMIT: 99991400,
  /** 群聊原生文本发送限频（2026-11 真机错误码） */
  CHAT_RATE_LIMIT: 230020,
} as const;

/** 仅这些码算「锚点确定性失效」——传输结果未知不算（否则会双卡竞速） */
export const REPLY_ANCHOR_TERMINAL_CODES: ReadonlySet<number> = new Set([
  CODE.MSG_NOT_FOUND,
  CODE.REPLY_ANCHOR_INVALID,
  CODE.MSG_RECALLED,
  CODE.MSG_DELETED,
]);

/** CardKit 瞬态错误（可自动重试） */
export const TRANSIENT_CODES: ReadonlySet<number> = new Set([
  2200, // CardKit 内部超时
  1663, // CardKit 服务端瞬态错误
  300000, // CardKit 通用内部错误
  CODE.RATE_LIMIT,
  CODE.CARD_RATE_LIMIT,
  CODE.CHAT_RATE_LIMIT,
]);

const RE_SUB_CODE = /ErrCode:\s*(\d+)/;
const RE_ELEMENT_NOT_FOUND_MSG = /not find elementID/i;
const RE_NOT_FOUND_ELEMENT_ID = /not find elementID\s*[:：]?\s*([A-Za-z0-9_-]+)/i;

/** 日志脱敏：token / secret / bearer 永不进日志（红线，不可省略） */
export function sanitizeMessage(msg: string): string {
  return msg
    .replace(/(tenant_access_token["\s:=]+)([A-Za-z0-9_-]{10,})/g, "$1***")
    .replace(/(app_secret["\s:=]+)([A-Za-z0-9]{10,})/g, "$1***")
    .replace(/(Bearer\s+)([A-Za-z0-9_-]{10,})/g, "$1***");
}

export class FeishuError extends Error {
  readonly code: number;
  readonly logId: string;

  constructor(message: string, code = 0, logId = "") {
    super(sanitizeMessage(message));
    this.name = "FeishuError";
    this.code = code;
    this.logId = logId;
  }

  override toString(): string {
    return this.logId ? `${super.toString()} [log_id=${this.logId}]` : super.toString();
  }

  /** 230099 包裹形态下提取 `ErrCode:` 子码 */
  extractSubCode(): number | null {
    const m = RE_SUB_CODE.exec(this.message);
    return m?.[1] ? Number(m[1]) : null;
  }
}

/** 本地字节预算预检失败（省一次注定 200860 的往返） */
export class CardSizeExceeded extends Error {
  readonly sizeBytes: number;
  readonly limitBytes: number;

  constructor(sizeBytes: number, limitBytes: number) {
    super(`card size ${sizeBytes} exceeds budget ${limitBytes}`);
    this.name = "CardSizeExceeded";
    this.sizeBytes = sizeBytes;
    this.limitBytes = limitBytes;
  }
}

function codeOf(e: unknown): number {
  return e instanceof FeishuError ? e.code : 0;
}

export function isDefinitiveReplyAnchorError(e: unknown): boolean {
  return REPLY_ANCHOR_TERMINAL_CODES.has(codeOf(e));
}

export function isElementLimitError(e: unknown): boolean {
  const code = codeOf(e);
  if (code === CODE.ELEMENT_LIMIT_DIRECT) return true;
  if (code === CODE.CONTENT_FAILED && e instanceof FeishuError) {
    return e.extractSubCode() === CODE.ELEMENT_LIMIT;
  }
  return false;
}

export function isSchemaError(e: unknown): boolean {
  if (codeOf(e) !== CODE.SCHEMA_ERROR) return false;
  return !RE_ELEMENT_NOT_FOUND_MSG.test(String(e));
}

export function isStreamingTimeoutError(e: unknown): boolean {
  return codeOf(e) === CODE.STREAMING_TIMEOUT;
}

export function isCardSizeError(e: unknown): boolean {
  return codeOf(e) === CODE.CARD_SIZE;
}

export function isElementNotFoundError(e: unknown): boolean {
  const code = codeOf(e);
  if (code === CODE.ELEMENT_NOT_FOUND || code === CODE.ELEMENT_NOT_FOUND_ALT) return true;
  if (code === CODE.SCHEMA_ERROR && RE_ELEMENT_NOT_FOUND_MSG.test(String(e))) return true;
  return false;
}

export function extractNotFoundElementId(e: unknown): string | null {
  if (!isElementNotFoundError(e)) return null;
  const m = RE_NOT_FOUND_ELEMENT_ID.exec(String(e));
  return m?.[1] ?? null;
}

export function isTransientError(e: unknown): boolean {
  const code = codeOf(e);
  if (code === CODE.CARD_SIZE) return false; // 确定性拒收
  if (TRANSIENT_CODES.has(code)) return true;
  if (code === CODE.CONTENT_FAILED && e instanceof FeishuError) {
    const sub = e.extractSubCode();
    return sub !== null && sub !== CODE.ELEMENT_LIMIT && sub !== CODE.CARD_SIZE;
  }
  return false;
}

export function isRateLimitError(e: unknown): boolean {
  const code = codeOf(e);
  return code === CODE.RATE_LIMIT || code === CODE.CARD_RATE_LIMIT || code === CODE.CHAT_RATE_LIMIT;
}

function httpHint(status?: number, bodySnippet?: string): string {
  const parts: string[] = [];
  if (status !== undefined) parts.push(`HTTP ${status}`);
  if (bodySnippet) parts.push(`body: ${JSON.stringify(bodySnippet.slice(0, 200))}`);
  return parts.length ? ` (${parts.join("; ")})` : "";
}

/**
 * 业务码裁决（HTTP 层异常由调用方处理）。
 *
 * 三条实证教训都编码在这里：
 * - `code` 缺失不能当成功（代理错误页恰好是 JSON 时会被误读成空数据）；
 * - `code` 非整数不能裸抛 TypeError（会绕过错误分类）；
 * - 非 JSON 响应直接报 HTTP 状态 + body 摘要，不猜「代理页」。
 */
export function parseApiResponse(
  payload: unknown,
  operation: string,
  logId = "",
  status?: number,
  bodySnippet = "",
): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new FeishuError(`${operation}: non-dict response payload${httpHint(status, bodySnippet)}`, 0, logId);
  }
  const obj = payload as Record<string, unknown>;
  if (!("code" in obj)) {
    throw new FeishuError(`${operation}: response missing code field${httpHint(status, bodySnippet)}`, 0, logId);
  }
  const raw = obj.code;
  const code = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(code)) {
    throw new FeishuError(
      `${operation}: malformed code ${String(raw).slice(0, 32)}, msg=${String(obj.msg ?? "").slice(0, 120)}` +
        httpHint(status, bodySnippet),
      0,
      logId,
    );
  }
  if (code === 0) return obj.data;
  throw new FeishuError(`${operation}: code=${code}, msg=${String(obj.msg ?? "")}`, code, logId);
}
