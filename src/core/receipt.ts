import { QianjiError } from "./errors.js";

export type SupportedCurrency = "JPY" | "CNY";

export interface ReceiptSource {
  totalText: string;
  receiptCurrency: SupportedCurrency;
  occurredAt: string;
  merchant: string;
  items: { name: string; lineTotalText?: string }[];
  itemization?: "complete" | "partial";
  accountId: string;
  categoryId: string;
  bookId?: string;
}

export interface StoredReceipt {
  source: ReceiptSource;
  accountCurrency: SupportedCurrency;
  totalCents: number;
  occurredAtSeconds: number;
  createdAt: number;
}

export function supportedCurrency(value: string): SupportedCurrency {
  if (value === "JPY" || value === "CNY") return value;
  throw new QianjiError({ kind: "invalid", message: `当前写入支持 JPY 和 CNY，收到币种 ${value || "未标注"}。` });
}

// 固定 ×100 足以无损覆盖 JPY 和 CNY。先解析为整数，再传给上游的十进制金额字段。
export function printedCents(text: string, currency: SupportedCurrency, signed = false): number {
  const raw = text.normalize("NFKC").trim();
  const match = /^([+-]?)\s*(JPY|CNY|RMB|人民币|¥)?\s*([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(JPY|CNY|RMB|日元|円|人民币|元)?$/i.exec(raw);
  const markerCurrency: Record<string, SupportedCurrency> = { JPY: "JPY", 円: "JPY", 日元: "JPY", CNY: "CNY", RMB: "CNY", 元: "CNY", 人民币: "CNY" };
  if (!match || (match[1] && match[3]) || [match[2], match[6]].some(tag => tag && tag !== "¥" && markerCurrency[tag.toUpperCase()] !== currency)) {
    throw new QianjiError({ kind: "invalid", message: `无法按 ${currency} 解析票面金额 ${text}。` });
  }
  const negative = (match[1] || match[3]) === "-";
  const digits = match[5] ?? "";
  if (digits.length > (currency === "JPY" ? 0 : 2)) {
    throw new QianjiError({ kind: "invalid", message: `${currency} 金额精度超限：${text}。` });
  }
  const cents = Number(match[4]!.replaceAll(",", "")) * 100 + Number(digits.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > 1e14 || (!signed && (!cents || negative))) {
    throw new QianjiError({ kind: "invalid", message: `金额超出有效范围：${text}。` });
  }
  return negative ? -cents : cents;
}

export function receiptTotalCents(source: ReceiptSource): number {
  const total = printedCents(source.totalText, source.receiptCurrency);
  const amounts = source.items.map(item => item.lineTotalText === undefined ? undefined :
    printedCents(item.lineTotalText, source.receiptCurrency, true));
  if (source.itemization !== "partial" && amounts.length && amounts.every(n => n !== undefined)) {
    if (amounts.reduce((sum, n) => sum + BigInt(n), 0n) !== BigInt(total)) {
      throw new QianjiError({ kind: "invalid", message: "票面明细合计与总额不符，请核对税费、折扣和行总额。" });
    }
  } else if (source.itemization === "complete") {
    throw new QianjiError({ kind: "invalid", message: "完整明细需要每一行的行总额。" });
  }
  return total;
}
