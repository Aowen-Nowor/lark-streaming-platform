import type { Ack, OutboundEnvelope } from "../protocol/types.js";

interface FallbackTransport {
  sendText(chatId: string, text: string): Promise<string>;
}
interface FallbackLogger {
  warn(message: string): void;
  error(message: string): void;
}
interface TextBucket {
  chatId: string;
  turnId: string;
  answer: string;
  pending: string;
  failed: boolean;
  finalized: boolean;
  outstanding: number;
  sending: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Native answers are emitted whole, after terminal frames and in-flight card
 * submissions settle. Never publish an irreversible partial streaming message. */
export class FallbackTextAggregator {
  private readonly buckets = new Map<string, TextBucket>();

  constructor(
    private readonly transport: FallbackTransport,
    private readonly logger: FallbackLogger = console,
    private readonly intervalMs = 300,
    private readonly presentation: (chatId: string, turnId: string) => { text: string; pending: boolean } =
      () => ({ text: "", pending: false }),
  ) {}

  begin(event: OutboundEnvelope): void {
    const bucket = this.bucket(event);
    bucket.outstanding++;
    this.record(bucket, event);
  }

  complete(event: OutboundEnvelope, failed: boolean): void {
    const bucket = this.bucket(event);
    bucket.outstanding--;
    bucket.failed ||= failed;
    if (bucket.finalized) this.schedule(bucket);
  }

  // Direct callers may also aggregate failed frames without a runtime wrapper.
  append(event: OutboundEnvelope): void {
    const bucket = this.bucket(event);
    this.record(bucket, event);
    bucket.failed = true;
    if (bucket.finalized) this.schedule(bucket);
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.buckets.values()].map((bucket) => this.flush(bucket, true)));
  }

  private record(bucket: TextBucket, event: OutboundEnvelope): void {
    if (event.event === "answer.delta") bucket.answer += String(event.payload.delta ?? "");
    else if (event.event === "answer.snapshot" || event.event === "answer.final") {
      if (typeof event.payload.text === "string") bucket.answer = event.payload.text;
    } else if (event.event === "deliver" && typeof event.payload.text === "string") {
      bucket.pending += event.payload.text;
      bucket.finalized = true;
    }
    if (["answer.final", "turn.ended", "turn.abort"].includes(event.event)) bucket.finalized = true;
  }

  private bucket(event: OutboundEnvelope): TextBucket {
    const key = event.chat_id + "\u0000" + (event.turn_id ?? "");
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { chatId: event.chat_id, turnId: event.turn_id ?? "", answer: "", pending: "",
        failed: false, finalized: false, outstanding: 0, sending: false };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private schedule(bucket: TextBucket): void {
    if (bucket.timer || bucket.sending) return;
    bucket.timer = setTimeout(() => {
      bucket.timer = undefined;
      void this.flush(bucket);
    }, this.intervalMs);
    bucket.timer.unref?.();
  }

  private async flush(bucket: TextBucket, force = false): Promise<void> {
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = undefined;
    if (bucket.sending || bucket.outstanding) return;
    const shown = this.presentation(bucket.chatId, bucket.turnId);
    if ((!bucket.finalized && !force) || shown.pending) {
      if (bucket.finalized) this.schedule(bucket);
      return;
    }
    // Only a proven prefix can be removed safely: snapshot corrections may
    // replace the answer rather than append to it.
    const answer = bucket.answer.startsWith(shown.text) ? bucket.answer.slice(shown.text.length) : bucket.answer;
    const text = bucket.pending + answer;
    bucket.sending = true;
    try {
      if (text && (bucket.failed || bucket.answer.length > 0)) await this.transport.sendText(bucket.chatId, text);
    } catch (err) {
      this.logger.warn("[fallback] sendText failed chat=" + bucket.chatId + " turn=" + bucket.turnId + ": " +
        (err instanceof Error ? err.message : String(err)));
    } finally {
      bucket.sending = false;
      this.buckets.delete(bucket.chatId + "\u0000" + bucket.turnId);
    }
  }
}

export function createSafeRuntimeEmit(opts: {
  runtimeName: string;
  submit: (event: OutboundEnvelope) => Promise<Ack>;
  fallback: FallbackTextAggregator;
  logger?: Pick<Console, "warn" | "error">;
}): (event: OutboundEnvelope) => Promise<void> {
  const logger = opts.logger ?? console;
  return async (event) => {
    opts.fallback.begin(event);
    let failed = true;
    try {
      const ack = await opts.submit(event);
      failed = ack.verdict !== "consumed";
      if (failed) logger.warn("[cli] " + opts.runtimeName + " frame " + event.event + " not consumed (" +
        (ack.detail ?? ack.verdict) + ") → aggregated native text");
    } catch (err) {
      logger.error("[cli] " + opts.runtimeName + " frame " + event.event + " failed: " +
        (err instanceof Error ? err.stack ?? err.message : String(err)));
    } finally {
      opts.fallback.complete(event, failed);
    }
  };
}
