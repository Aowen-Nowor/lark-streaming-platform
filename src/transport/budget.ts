/**
 * 卡片字节预算 — 27000 bytes 本地预检（03-card-schema §6 / 前代 OPT-1c）。
 *
 * 官方单卡上限约 30KB（200860 确定性拒收）；27000 是前代生产实测安全值，
 * 留出外围开销裕度。裁剪策略在渲染层（trimToBudget），本层只测量与拦截。
 */

import { CardSizeExceeded } from "./errors.js";

export const CARD_BYTE_BUDGET = 27_000;

export function measureCardBytes(card: unknown): number {
  return Buffer.byteLength(JSON.stringify(card), "utf8");
}

export function assertCardSize(card: unknown, limit = CARD_BYTE_BUDGET): number {
  const size = measureCardBytes(card);
  if (size > limit) throw new CardSizeExceeded(size, limit);
  return size;
}
