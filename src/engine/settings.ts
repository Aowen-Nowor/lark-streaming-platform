/**
 * 引擎设置 — 02-engine §2 定时器表。默认值全部来自前代生产实证，
 * 越界值一律钳制（配置错误不能阻断消息主链）。
 */

export interface EngineSettings {
  panelDefaultExpanded: boolean;
  watchdogIdleSec: number;
  sessionRenewAgeSec: number;
  panelFlushSec: number;
  clarifyWindowSec: number;
  cardTtlSec: number;
  gcCooldownSec: number;
  pendingMax: number;
  degradeCooldownRateLimitSec: number;
  degradeCooldownOtherSec: number;
  gcSweepSec: number;
}

const clamp = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(n, lo), hi);
};

export const DEFAULT_SETTINGS: EngineSettings = {
  panelDefaultExpanded: false,
  watchdogIdleSec: 300,
  sessionRenewAgeSec: 540,
  panelFlushSec: 0.2,
  clarifyWindowSec: 1.2,
  cardTtlSec: 600,
  gcCooldownSec: 60,
  // Streaming frames share one mailbox; reserve capacity for lifecycle barriers.
  pendingMax: 16,
  degradeCooldownRateLimitSec: 60,
  degradeCooldownOtherSec: 30,
  gcSweepSec: 30,
};

export function normalizeSettings(input: Partial<EngineSettings> = {}): EngineSettings {
  return {
    panelDefaultExpanded: typeof input.panelDefaultExpanded === "boolean"
      ? input.panelDefaultExpanded
      : DEFAULT_SETTINGS.panelDefaultExpanded,
    watchdogIdleSec: clamp(input.watchdogIdleSec ?? DEFAULT_SETTINGS.watchdogIdleSec, 60, 1800, 300),
    sessionRenewAgeSec: clamp(input.sessionRenewAgeSec ?? DEFAULT_SETTINGS.sessionRenewAgeSec, 60, 590, 540),
    panelFlushSec: clamp(input.panelFlushSec ?? DEFAULT_SETTINGS.panelFlushSec, 0, 5, 0.2),
    clarifyWindowSec: clamp(input.clarifyWindowSec ?? DEFAULT_SETTINGS.clarifyWindowSec, 0, 30, 1.2),
    cardTtlSec: clamp(input.cardTtlSec ?? DEFAULT_SETTINGS.cardTtlSec, 60, 86_400, 600),
    gcCooldownSec: clamp(input.gcCooldownSec ?? DEFAULT_SETTINGS.gcCooldownSec, 10, 3600, 60),
    pendingMax: Math.round(clamp(input.pendingMax ?? DEFAULT_SETTINGS.pendingMax, 8, 4096, 16)),
    degradeCooldownRateLimitSec: clamp(
      input.degradeCooldownRateLimitSec ?? DEFAULT_SETTINGS.degradeCooldownRateLimitSec,
      5,
      3600,
      60,
    ),
    degradeCooldownOtherSec: clamp(
      input.degradeCooldownOtherSec ?? DEFAULT_SETTINGS.degradeCooldownOtherSec,
      5,
      3600,
      30,
    ),
    gcSweepSec: clamp(input.gcSweepSec ?? DEFAULT_SETTINGS.gcSweepSec, 5, 300, 30),
  };
}
