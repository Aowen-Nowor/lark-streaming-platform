/**
 * 瞬态重试 — 前代 v1.3.x / v2.0.32 退避语义（04-knowledge-freeze §1）：
 * CardKit 瞬态码亚秒级 0.1/0.3/0.6；限频 99991400 / 200937 秒级 1/3/6（三连快重试
 * 只会继续撞墙）；网络错误同瞬态；200860 确定性拒收永不重试。
 */

import { FeishuError, isRateLimitError, isTransientError } from "./errors.js";

export const TRANSIENT_RETRY_DELAYS = [0.1, 0.3, 0.6] as const;
export const RATE_LIMIT_RETRY_DELAYS = [1.0, 3.0, 6.0] as const;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class NetworkError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "NetworkError";
  }
}

export interface RetryOptions {
  maxRetries?: number;
  /** 测试注入（避免真实等待） */
  delay?: (ms: number) => Promise<void>;
}

/**
 * 执行操作，瞬态/网络错误自动重试。
 *
 * 取消（AbortError）必须穿透，永不吞——前代 v1.3.4 红线。
 */
export async function retryTransient<T>(
  operation: string,
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? TRANSIENT_RETRY_DELAYS.length;
  const wait = opts.delay ?? sleep;
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      lastError = err;
      const transient = err instanceof FeishuError && isTransientError(err);
      const network = err instanceof NetworkError;
      if (!transient && !network) throw err;
      if (attempt === maxRetries) break;
      const delays = transient && isRateLimitError(err) ? RATE_LIMIT_RETRY_DELAYS : TRANSIENT_RETRY_DELAYS;
      const delay = delays[Math.min(attempt, delays.length - 1)] ?? 1;
      console.warn(
        `[retry] ${operation} attempt=${attempt + 1}/${maxRetries} ` +
          `code=${err instanceof FeishuError ? err.code : "network"} delay=${delay}s`,
      );
      await wait(delay * 1000);
    }
  }
  throw lastError;
}
