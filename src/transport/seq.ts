/**
 * CardKit sequence 自愈 — 300317 / 200850 主流程闭环（04 §Q1/Q2，真火实证）。
 *
 * - 300317：重放/回退 seq 必冲突；seq+1 立即自愈，跳号允许。走到这里的调用
 *   全是全量语义（answer 缓冲 / 状态快照 / 页脚），重发幂等。
 * - 200850：流式会话 ~10min 寿命；恢复动作 = seq+1 → reopen → seq+1 重发，
 *   成功后刷新会话起点（主动续期基线）。
 * - 上限 3：网络重试最多让服务端领先一次，200850 自愈一次吃 2 个 seq，3 是
 *   防御余量；超限上抛交引擎降级红线兜住（消息永不丢）。
 */

import { CODE } from "./errors.js";

export const MAX_SEQ_RECOVERIES = 3;

export function isSeqConflict(e: unknown): boolean {
  return e instanceof Error && (e as { code?: number }).code === CODE.SEQ_CONFLICT;
}

export function isStreamTimeout(e: unknown): boolean {
  return e instanceof Error && (e as { code?: number }).code === CODE.STREAMING_TIMEOUT;
}

/** 需要被自愈逻辑读写的状态：只要求一个可变 seq（引擎回合状态） */
export interface SeqState {
  seq: number;
  streamSessionAt?: number;
}

export interface SeqRecoveryOptions {
  what: string;
  /** 200850 的重开动作；缺省时 200850 原样上抛 */
  reopen?: (seq: number) => Promise<void>;
  /** 注入时钟（可测试性红线：helper 不自读时钟写引擎状态） */
  clock?: () => number;
}

export async function callWithSeqRecovery(
  state: SeqState,
  send: (seq: number) => Promise<void>,
  opts: SeqRecoveryOptions,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_SEQ_RECOVERIES; attempt++) {
    try {
      await send(state.seq);
      return;
    } catch (err) {
      if (attempt === MAX_SEQ_RECOVERIES - 1) throw err;
      if (opts.reopen && isStreamTimeout(err)) {
        state.seq += 1;
        console.warn(`[seq] 200850 on ${opts.what} — reopen (seq=${state.seq}) and resend`);
        await opts.reopen(state.seq);
        state.streamSessionAt = opts.clock ? opts.clock() : state.streamSessionAt;
        state.seq += 1;
        continue;
      }
      if (!isSeqConflict(err)) throw err;
      state.seq += 1;
      console.warn(`[seq] 300317 on ${opts.what} — self-heal #${attempt + 1} seq=${state.seq}`);
    }
  }
}
