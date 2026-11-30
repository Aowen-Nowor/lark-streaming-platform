/**
 * 测试用假传输：只实现引擎消费面，记录调用，可注入失败。
 * 与生产 FeishuTransport 同一签名，但不发任何网络请求。
 */

export class FakeTransport {
  readonly calls: { op: string; args: unknown }[] = [];
  readonly counts: Record<string, number> = {};
  private failNext = new Map<string, Error[]>();
  private failAlways = new Map<string, Error>();
  private cardN = 0;

  failOnce(op: string, err: Error): void {
    const list = this.failNext.get(op) ?? [];
    list.push(err);
    this.failNext.set(op, list);
  }

  failOn(op: string, err: Error): void {
    this.failAlways.set(op, err);
  }

  clearFailures(): void {
    this.failNext.clear();
    this.failAlways.clear();
  }

  private record(op: string, args: unknown): void {
    this.counts[op] = (this.counts[op] ?? 0) + 1;
    const err = this.failAlways.get(op) ?? this.failNext.get(op)?.shift();
    if (err) throw err;
    this.calls.push({ op, args });
  }

  callsOf(op: string): unknown[] {
    return this.calls.filter((c) => c.op === op).map((c) => c.args);
  }

  async cardkitCreate(): Promise<string> {
    this.record("cardkitCreate", {});
    this.cardN += 1;
    return `card_${this.cardN}`;
  }

  async sendCardByIdToChat(chatId: string, cardId: string): Promise<string> {
    this.record("sendCardByIdToChat", { chatId, cardId });
    return `om_${this.cardN}`;
  }

  async replyCardById(messageId: string, cardId: string): Promise<string> {
    this.record("replyCardById", { messageId, cardId });
    return `om_r_${this.cardN}`;
  }

  async cardkitStreamElement(cardId: string, elementId: string, content: string, sequence = 0): Promise<void> {
    this.record("cardkitStreamElement", { cardId, elementId, content, sequence });
  }

  async cardkitUpdate(cardId: string, card: unknown, sequence = 0): Promise<void> {
    this.record("cardkitUpdate", { cardId, card, sequence });
  }

  async cardkitCloseStreaming(cardId: string, card: unknown, sequence = 0): Promise<void> {
    this.record("cardkitCloseStreaming", { cardId, card, sequence });
  }

  async cardkitVerifyClosed(cardId: string, elementId: string, content: string, sequence: number): Promise<boolean> {
    this.record("cardkitVerifyClosed", { cardId, elementId, content, sequence });
    return true;
  }

  async cardkitReopenStreaming(cardId: string, card: unknown, sequence = 0): Promise<void> {
    this.record("cardkitReopenStreaming", { cardId, card, sequence });
  }

  async deliverCard(chatId: string, card: unknown): Promise<string> {
    this.record("deliverCard", { chatId, card });
    this.cardN += 1;
    return `om_d_${this.cardN}`;
  }

  async sendText(chatId: string, text: string): Promise<string> {
    this.record("sendText", { chatId, text });
    return `om_t_${this.cardN}`;
  }
}

/** 构造 LSEP/2 出站帧（测试用） */
export function frame(
  event: string,
  payload: Record<string, unknown> = {},
  opts: { chat?: string; turn?: string; frame?: string } = {},
): Record<string, unknown> {
  return {
    v: 2,
    event,
    frame_id: opts.frame ?? `f_${Math.random().toString(36).slice(2, 10)}`,
    chat_id: opts.chat ?? "oc_test",
    turn_id: opts.turn ?? "t1",
    payload,
  };
}
