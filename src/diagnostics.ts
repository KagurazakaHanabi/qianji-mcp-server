/**
 * 外币诊断：只观察，不改存储。
 *
 * 目的：在决定「金额怎么存」之前，先用真实账号的数据回答两个问题——
 *   1. 钱迹的账单上到底有没有币种信息（`extra.curr` 还是别的字段）？
 *   2. 外币账单的 `money` 是原币金额，还是已经折算成本位币？
 *
 * 输出一律脱敏（不给备注全文、默认不给金额原值），方便整段贴到 issue。
 * 想看原值：`QIANJI_DUMP_FOREIGN=1`。
 */

export interface ForeignBillSample {
  /** 只给前 6 位。 */
  idPrefix: string;
  bookId: string;
  type: number;
  /** 判定出来的币种；无法判定为「未标注」。 */
  currency: string;
  /** 币种从哪来：extra.curr / 账本 / 无从判断。 */
  currencySource: "extra" | "book" | "none";
  /** 金额只给形态（整数 / 2 位小数 / …），不给数值。 */
  moneyShape: string;
  /** 账单日期 YYYY-MM-DD。 */
  date: string;
  /** extra 里出现的键名（不含值）。 */
  extraKeys: string[];
  remarkLength: number;
  /** 只有 dumpValues 时才带原值，默认不带。 */
  values?: { money: unknown; extra: unknown };
}

export interface CurrencyInventory {
  books: Array<{ id: string; name: string; currency: string; fromUpstream: boolean }>;
  /** 账户的币种分布。 */
  assets: Record<string, number>;
  /** 账单的币种分布（含从账本推断出来的）。 */
  bills: Record<string, number>;
  /** 账单自带 extra.curr 的条数。 */
  taggedBills: number;
  /** 需要靠账本/账户推断（或推断不出来）的条数。 */
  untaggedBills: number;
  /** 账单 extra 里出现过的键 → 出现次数。 */
  extraKeys: Record<string, number>;
  /** 账单顶层出现过的键 → 出现次数。 */
  billKeys: Record<string, number>;
  /** 非 CNY 的样本。 */
  samples: ForeignBillSample[];
  notes: string[];
}

export interface SummarizeInput {
  books: ReadonlyArray<{ id: string; name: string; currency: string; raw?: Record<string, unknown> }>;
  assets: ReadonlyArray<{ id: number; name: string; raw?: Record<string, unknown> }>;
  /** 每项只要 bookId 和上游原始对象。 */
  bills: ReadonlyArray<{ bookId: string; raw?: Record<string, unknown> }>;
  sampleLimit?: number;
  dumpValues?: boolean;
}

const UNTAGGED = "未标注";
const BASE_CURRENCY = "CNY";

/** 金额形态：只描述小数位，不暴露数值。 */
export function moneyShape(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "非数字";
  const s = String(value);
  if (/e/i.test(s)) return "科学计数法";
  const dot = s.indexOf(".");
  if (dot < 0) return "整数";
  const digits = s.length - dot - 1;
  if (digits > 6) return `超过 6 位小数（${digits} 位）`;
  return `${digits} 位小数`;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bump(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1;
}

function dateOf(time: unknown): string {
  if (typeof time !== "number" || !Number.isFinite(time)) return "未知";
  return new Date(time * 1000).toISOString().slice(0, 10);
}

/** 诊断结论：把「看到的现象」翻译成「下一步该做什么」。 */
export function buildNotes(inv: Omit<CurrencyInventory, "notes">): string[] {
  const notes: string[] = [];
  const total = inv.taggedBills + inv.untaggedBills;
  if (total === 0) {
    notes.push("镜像里没有账单，先跑 qianji_sync 再诊断。");
    return notes;
  }

  const nonBase = Object.keys(inv.bills)
    .filter((c) => c !== BASE_CURRENCY && c !== UNTAGGED)
    .sort();
  const nonBaseCount = nonBase.reduce((sum, c) => sum + (inv.bills[c] ?? 0), 0);

  if (inv.taggedBills === 0) {
    notes.push("账单上没有 extra.curr：币种不在账单上，只能按账户/账本币种理解 money 的口径。");
  } else if (nonBaseCount === 0) {
    notes.push("所有带币种的账单都是 CNY：money 很可能已经是本位币金额，统计继续单币种即可。");
  }

  if (nonBaseCount > 0) {
    notes.push(
      `有 ${nonBaseCount} 条非 CNY 账单（${nonBase.join("/")}）：拿其中一条和 App 里同一笔对照——` +
        "money 若等于 App 显示的原币金额，说明 money 是原币；若等于 App 折成本位币后的数字，说明已折算。",
    );
  }

  if (inv.untaggedBills > 0 && nonBaseCount > 0) {
    notes.push(`另有 ${inv.untaggedBills} 条账单不带币种，可能是老数据或非外币账本，不要当成 CNY 求和。`);
  }

  const extraKeyList = Object.keys(inv.extraKeys);
  if (extraKeyList.some((k) => /rate|exch|fee|transfee|curr/i.test(k))) {
    notes.push(`extra 里出现汇率/手续费相关键（${extraKeyList.join(", ")}），汇率信息可能就在 extra 里，记下来再决定要不要引入换算。`);
  }

  notes.push("样本金额默认脱敏；要看原值设 QIANJI_DUMP_FOREIGN=1。");
  return notes;
}

export function summarizeCurrencies(input: SummarizeInput): CurrencyInventory {
  const { books, assets, bills } = input;
  const sampleLimit = input.sampleLimit ?? 5;
  const dumpValues = input.dumpValues ?? false;

  const bookCurrency = new Map<string, { currency: string; fromUpstream: boolean }>();
  for (const b of books) {
    const upstream = asObject(b.raw)?.["currency"];
    bookCurrency.set(b.id, {
      currency: typeof upstream === "string" && upstream !== "" ? upstream : b.currency,
      fromUpstream: typeof upstream === "string" && upstream !== "",
    });
  }

  const assetCurrencies: Record<string, number> = {};
  for (const a of assets) {
    const c = asObject(a.raw)?.["currency"];
    bump(assetCurrencies, typeof c === "string" && c !== "" ? c : UNTAGGED);
  }

  const bills4 = input.bills;
  const billCurrencies: Record<string, number> = {};
  const extraKeys: Record<string, number> = {};
  const billKeys: Record<string, number> = {};
  let taggedBills = 0;
  let untaggedBills = 0;
  const candidates: ForeignBillSample[] = [];

  for (const bill of bills4) {
    const raw = bill.raw ?? {};
    const extra = asObject(raw["extra"]);
    const curr = extra?.["curr"];
    const tagged = typeof curr === "string" && curr !== "";

    let currency: string;
    let source: "extra" | "book" | "none";
    if (tagged) {
      currency = String(curr);
      source = "extra";
      taggedBills += 1;
    } else {
      const fromBook = bookCurrency.get(bill.bookId);
      if (fromBook && fromBook.fromUpstream) {
        currency = fromBook.currency;
        source = "book";
      } else {
        currency = UNTAGGED;
        source = "none";
      }
      untaggedBills += 1;
    }
    bump(billCurrencies, currency);

    for (const k of Object.keys(extra ?? {})) bump(extraKeys, k);
    for (const k of Object.keys(raw)) bump(billKeys, k);

    const isForeign = currency !== BASE_CURRENCY;
    if (isForeign) {
      candidates.push({
        idPrefix: typeof raw["id"] === "string" || typeof raw["id"] === "number" ? `${String(raw["id"]).slice(0, 6)}…` : "未知",
        bookId: bill.bookId,
        type: typeof raw["type"] === "number" ? raw["type"] : -1,
        currency,
        currencySource: source,
        moneyShape: moneyShape(raw["money"]),
        date: dateOf(raw["time"]),
        extraKeys: Object.keys(extra ?? {}),
        remarkLength: typeof raw["remark"] === "string" ? raw["remark"].length : 0,
        ...(dumpValues ? { values: { money: raw["money"], extra: extra ?? null } } : {}),
      });
    }
  }

  // 优先展示「明确标了外币」的样本，其次才是靠账本推断出来的。
  candidates.sort((a, b) => {
    const rank = (s: ForeignBillSample): number => (s.currencySource === "extra" ? 0 : 1);
    return rank(a) - rank(b);
  });

  const base: Omit<CurrencyInventory, "notes"> = {
    books: books.map((b) => ({
      id: b.id,
      name: b.name,
      currency: bookCurrency.get(b.id)?.currency ?? b.currency,
      fromUpstream: bookCurrency.get(b.id)?.fromUpstream ?? false,
    })),
    assets: assetCurrencies,
    bills: billCurrencies,
    taggedBills,
    untaggedBills,
    extraKeys,
    billKeys,
    samples: candidates.slice(0, sampleLimit),
  };

  return { ...base, notes: buildNotes(base) };
}

function histogram(counter: Record<string, number>): string {
  const entries = Object.entries(counter).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return "（无）";
  return entries.map(([k, v]) => `${k}×${v}`).join("，");
}

function keyList(counter: Record<string, number>): string {
  const entries = Object.entries(counter).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return "（无）";
  return entries.map(([k, v]) => (v > 1 ? `${k}(${v})` : k)).join(", ");
}

/** 渲染成可直接贴进 issue / 聊天窗口的文本行。 */
export function formatInventory(inv: CurrencyInventory): string[] {
  const lines: string[] = ["【外币诊断（只读，不改存储）】"];

  lines.push(`  账本币种：${inv.books.map((b) => `${b.id} ${b.name}=${b.currency}${b.fromUpstream ? "" : "(缺省)"}`).join("；") || "（无）"}`);
  lines.push(`  账户币种：${histogram(inv.assets)}`);
  lines.push(`  账单币种：${histogram(inv.bills)}（自带 extra.curr ${inv.taggedBills} 条，靠账本推断/无标注 ${inv.untaggedBills} 条）`);
  lines.push(`  extra 键：${keyList(inv.extraKeys)}`);
  lines.push(`  账单顶层键：${keyList(inv.billKeys)}`);

  if (inv.samples.length === 0) {
    lines.push("  非 CNY 样本：无");
  } else {
    lines.push(`  非 CNY 样本 ${inv.samples.length} 条：`);
    for (const s of inv.samples) {
      const v = s.values ? ` money=${JSON.stringify(s.values.money)} extra=${JSON.stringify(s.values.extra)}` : "";
      lines.push(
        `    - id=${s.idPrefix} 账本=${s.bookId} type=${s.type} 币种=${s.currency}(${s.currencySource}) ` +
          `金额形态=${s.moneyShape} 日期=${s.date} 备注长度=${s.remarkLength} extra键=[${s.extraKeys.join(",")}]${v}`,
      );
    }
  }

  for (const n of inv.notes) lines.push(`  判读：${n}`);
  return lines;
}
