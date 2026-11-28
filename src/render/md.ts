/**
 * markdown 卫生化 — 03-card-schema §7（前代 v2.0.21 审计 R5/R6 迁移）。
 *
 * 三条生产教训：
 * 1. `<at>` 标签可 @所有人（安全红线），默认剥掉；
 * 2. 表格数量无上限会撑爆卡片字节预算，超限降级为等宽文本；
 * 3. 流式输出可能停在未闭合的代码围栏里，分块要按围栏状态感知。
 */

const MAX_SINGLE_TABLE_ROWS = 40;
const MAX_TABLES = 3;

export interface SanitizeOptions {
  allowAtUsers?: boolean;
  maxTables?: number;
}

export function sanitizeMarkdown(input: string, opts: SanitizeOptions = {}): string {
  let text = input;
  if (!opts.allowAtUsers) {
    // <at id=all></at> / <at user_id="ou_x"></at>
    text = text.replace(/<at\b[^>]*>.*?<\/at>/gis, "").replace(/<at\b[^>]*\/>/gi, "");
  }
  return limitTables(text, opts.maxTables ?? MAX_TABLES);
}

/** 表格超限时降级为代码块（保内容，不保渲染） */
export function limitTables(text: string, maxTables: number): string {
  const blocks = text.split(/(?=^\|)/m);
  let seen = 0;
  return blocks
    .map((block) => {
      if (!block.startsWith("|")) return block;
      seen += 1;
      if (seen <= maxTables) {
        const lines = block.split("\n");
        if (lines.length > MAX_SINGLE_TABLE_ROWS + 2) {
          const head = lines.slice(0, MAX_SINGLE_TABLE_ROWS + 2).join("\n");
          return `${head}\n\n…`;
        }
        return block;
      }
      return ["```", block.replace(/\n+$/, ""), "```", ""].join("\n");
    })
    .join("");
}

/** 围栏状态（流式分块时只切在围栏外，避免渲染出半截代码块） */
export function fenceOpen(text: string): boolean {
  let open = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) open = !open;
  }
  return open;
}

/** 按字符预算切分长文本（保证围栏闭合） */
export function splitLongText(text: string, limit: number): string[] {
  if (Buffer.byteLength(text, "utf8") <= limit) return [text];
  const out: string[] = [];
  let buf = "";
  for (const ch of text) {
    if (Buffer.byteLength(buf + ch, "utf8") > limit) {
      if (fenceOpen(buf)) buf += "\n```\n";
      out.push(buf);
      buf = "";
    }
    buf += ch;
  }
  if (buf) out.push(buf);
  return out;
}

/** 转义用户可见的自由文本（选项、文件名），不解释 markdown */
export function escapeMd(text: string): string {
  return text.replace(/([*_~`[\]()#>])/g, "\\$1");
}

/** 保尾部截断（answer 裁剪语义：留结尾，标注被截断） */
export function truncateTail(text: string, maxBytes: number, note: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = Array.from(text);
  let keep = "";
  for (let i = chars.length - 1; i >= 0; i--) {
    const next = (chars[i] ?? "") + keep;
    if (Buffer.byteLength(next + note, "utf8") > maxBytes) break;
    keep = next;
  }
  return note + keep;
}
