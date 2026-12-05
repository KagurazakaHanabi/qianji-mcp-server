/**
 * 上游 JSON → 领域模型的唯一转换层。
 *
 * 这里集中回答「我们到底依赖上游哪些字段」。上游改名字，只改这个文件；
 * 上游少给字段，这里抛 ContractError（带缺失路径），而不是把 undefined
 * 一路静默传成空字符串喂给模型。
 */
import { ContractError, QianjiError } from "./core/errors.js";
import type { Asset, Bill, Book, Category, CurrencyRate, SyncPullPage, SyncResult } from "./core/types.js";

/**
 * 上游的 int64 id 直接 JSON.parse 会丢精度（19 位 > 2^53）。
 * 所以在解析**之前**把「位数 ≥16 的整数字面量」改写成字符串字面量。
 *
 * 判据：这些响应里只有 id 类字段会超过 16 位；时间戳是 10 位、金额是小数、
 * 计数是小整数，所以不会误伤。
 */
export function parseUpstreamJson(text: string): unknown {
  const guarded = text.replace(/(?<=[:,[\s])(-?\d{16,})(?=[,}\]])/g, '"$1"');
  try {
    return JSON.parse(guarded);
  } catch (e) {
    throw new QianjiError({
      kind: "contract",
      message: "上游返回的不是合法 JSON",
      details: { sample: text.slice(0, 300) },
    });
  }
}

export type JsonObject = Record<string, unknown>;

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function expectObject(v: unknown, path: string): JsonObject {
  if (!isObject(v)) throw new ContractError(path, [`${path} 应为对象`]);
  return v;
}

/** 取 body.data，缺失即契约错误。 */
export function expectData(body: unknown, route: string): JsonObject {
  const root = expectObject(body, `${route}.body`);
  const data = root["data"];
  if (!isObject(data)) throw new ContractError(route, ["data"]);
  return data;
}

export function asList(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) throw new ContractError(path, [path]);
  return v;
}

/** 安全取整数字段：接受 number 或数字字符串，取不到就抛。 */
export function intField(obj: JsonObject, keys: readonly string[], path: string): number {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  }
  throw new ContractError(path, keys.map((k) => `${path}.${k}`));
}

export function optIntField(obj: JsonObject, keys: readonly string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  }
  return undefined;
}

/** id 类字段：必须转成字符串，数字和字符串都接受。 */
export function idField(obj: JsonObject, keys: readonly string[], path: string): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  throw new ContractError(path, keys.map((k) => `${path}.${k}`));
}

/** 账本 id 可能是 19 位 int64（有账号确实是），一律保留成字符串。 */
export function bookIdOf(obj: JsonObject, fallback: string): string {
  const v = obj["bookid"];
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return fallback;
}

export function optStr(obj: JsonObject, keys: readonly string[], fallback = ""): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string") return v;
    if (typeof v === "number") return String(v);
  }
  return fallback;
}

/** 金额：上游是「元」的浮点数，一律转成整数分。 */
export function toCents(yuan: number): number {
  return Math.round(yuan * 100);
}

export function centsToString(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, "0");
  return `${sign}${yuan}.${rest}`;
}

// ---------------------------------------------------------------- 账本

export function normalizeBooks(body: unknown): Book[] {
  const data = expectData(body, "book/list");
  return asList(data["list"], "book/list.data.list").map((raw, i) => {
    const b = expectObject(raw, `book/list.data.list[${i}]`);
    return {
      id: idField(b, ["bookid", "id"], `book/list.data.list[${i}]`),
      name: optStr(b, ["name"], `账本${i + 1}`),
      currency: optStr(b, ["currency"], ""),
      raw: b,
    } satisfies Book;
  });
}

// ---------------------------------------------------------------- 分类

export function normalizeCategories(body: unknown, bookId: string): Category[] {
  const data = expectData(body, "category/listv2");
  const out: Category[] = [];
  const walk = (items: unknown[], parentId: number | null): void => {
    for (const raw of items) {
      const c = expectObject(raw, "category/listv2.data.list[]");
      const id = intField(c, ["id", "cateid"], "category/listv2.data.list[].id");
      const type = (optIntField(c, ["type", "t"]) ?? 0) === 1 ? 1 : 0;
      out.push({
        id,
        bookId,
        name: optStr(c, ["name"], `分类${id}`),
        parentId,
        type,
        ...(typeof c["icon"] === "string" ? { icon: c["icon"] } : {}),
        ...(c["hide"] === 1 || c["hidden"] === true || c["status"] === 0 ? { hidden: true } : {}),
        raw: c,
      });
      const sub = c["sublist"];
      if (Array.isArray(sub) && sub.length > 0) walk(sub, id);
    }
  };
  walk(asList(data["list"], "category/listv2.data.list"), null);
  return out;
}

// ---------------------------------------------------------------- 资产

export function normalizeAssets(body: unknown, bookId: string, archived = false): Asset[] {
  const data = expectData(body, "asset/list");
  return asList(data["list"], "asset/list.data.list").map((raw, i) => {
    const a = expectObject(raw, `asset/list.data.list[${i}]`);
    const money = a["money"];
    return {
      id: intField(a, ["id"], `asset/list.data.list[${i}].id`),
      bookId,
      name: optStr(a, ["name"], `账户${i + 1}`),
      ...(optIntField(a, ["type"]) !== undefined ? { type: optIntField(a, ["type"])! } : {}),
      ...(typeof money === "number" ? { balanceCents: toCents(money) } : {}),
      raw: { ...a, ...(archived ? { _archived: true } : {}) },
    } satisfies Asset;
  });
}

// ---------------------------------------------------------------- 同步流

export function normalizeSyncPage(body: unknown, bookId: string): SyncPullPage {
  // 上游这一路有时把结果放在 data 里，有时直接放在信封顶层（两个参考实现都做了兜底）。
  const data = isObject(body) && !isObject(body["data"]) && (body["changes"] !== undefined || body["hasmore"] !== undefined)
    ? body
    : expectData(body, "syncv2/pull");
  const changes = data["changes"];
  const bills: Bill[] = [];
  const categories: Category[] = [];
  let unknownChangeCount = 0;

  if (Array.isArray(changes)) {
    for (const raw of changes) {
      if (!isObject(raw)) {
        unknownChangeCount += 1;
        continue;
      }
      // 账单一定有钱和时间；分类有 name 但没有 money。用这个特征分流。
      if (raw["money"] !== undefined || raw["time"] !== undefined) {
        bills.push(normalizeBill(raw, bookId));
      } else if (raw["name"] !== undefined) {
        categories.push(...normalizeCategoryObject(raw, bookId));
      } else {
        unknownChangeCount += 1;
      }
    }
  }

  const deletes = data["deletes"];
  const deletedBillIds = Array.isArray(deletes)
    ? deletes
        .map((d) => {
          if (typeof d === "string" || typeof d === "number") return String(d);
          return isObject(d) ? idField(d, ["id", "billid"], "syncv2/pull.data.deletes[]") : "";
        })
        .filter((s) => s !== "")
    : [];

  const rawLastTimes = data["lasttimes"];
  const serverLastTimes: Record<string, number> = {};
  if (isObject(rawLastTimes)) {
    for (const [k, v] of Object.entries(rawLastTimes)) {
      if (typeof v === "number" && Number.isFinite(v)) serverLastTimes[k] = v;
      else if (typeof v === "string" && /^-?\d+$/.test(v)) serverLastTimes[k] = Number(v);
    }
  } else if (typeof rawLastTimes === "string") {
    try {
      const parsed: unknown = JSON.parse(rawLastTimes);
      if (isObject(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v)) serverLastTimes[k] = v;
        }
      }
    } catch {
      /* 上游偶尔给空字符串，忽略 */
    }
  }

  const pageOffset = optIntField(data, ["pageoffset"]) ?? 0;
  const pageSign = optStr(data, ["pagesign"], "");
  const hasMoreRaw = data["hasmore"];
  const hasMore =
    hasMoreRaw === 1 ||
    hasMoreRaw === "1" ||
    hasMoreRaw === true ||
    (typeof hasMoreRaw === "number" && hasMoreRaw > 0);

  return {
    bookId,
    bills,
    categories,
    deletedBillIds,
    hasMore,
    nextOffset: hasMore ? pageOffset : 0,
    nextPageSign: hasMore ? pageSign : "",
    ...(Object.keys(serverLastTimes).length > 0 ? { serverLastTimes } : {}),
    unknownChangeCount,
    raw: body,
  };
}

function normalizeCategoryObject(c: JsonObject, fallbackBookId: string, parentId: number | null = null): Category[] {
  const bookId = bookIdOf(c, fallbackBookId);
  const id = intField(c, ["id", "cateid"], "syncv2/pull.changes[].id");
  const type = (optIntField(c, ["type", "t"]) ?? 0) === 1 ? 1 : 0;
  const out: Category[] = [
    {
      id,
      bookId,
      name: optStr(c, ["name"], `分类${id}`),
      parentId: optIntField(c, ["parentid", "parent"]) ?? parentId,
      type,
      raw: c,
    },
  ];
  const sub = c["sublist"];
  if (Array.isArray(sub)) {
    for (const s of sub) if (isObject(s)) out.push(...normalizeCategoryObject(s, bookId, id));
  }
  return out;
}

export function normalizeBill(b: JsonObject, bookId: string): Bill {
  const money = b["money"];
  if (typeof money !== "number") {
    throw new ContractError("syncv2/pull.bill", ["money"]);
  }
  return {
    id: idField(b, ["id"], "syncv2/pull.bill.id"),
    bookId: bookIdOf(b, bookId),
    type: optIntField(b, ["type"]) ?? 0,
    moneyCents: toCents(money),
    cateId: optIntField(b, ["cateid"]) ?? -1,
    assetId: optIntField(b, ["assetid"]) ?? -1,
    time: intField(b, ["time"], "syncv2/pull.bill.time"),
    ...(optIntField(b, ["createtime"]) !== undefined ? { createdAt: optIntField(b, ["createtime"])! } : {}),
    ...(optIntField(b, ["updatetime"]) !== undefined ? { updatedAt: optIntField(b, ["updatetime"])! } : {}),
    remark: optStr(b, ["remark"], ""),
    status: optIntField(b, ["status"]) ?? 1,
    raw: b,
  };
}

// ---------------------------------------------------------------- 写接口

/** 把 new_ids / update_ids / del_ids 这类「id 数组」拍平成字符串数组。 */
function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item !== "") out.push(item);
    else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
  }
  return out;
}

/**
 * `bill/syncall` 的响应。真实形状：
 * `{"data":{"sync_result":{"bill":{"new_ids":[…],"update_ids":[…],"del_ids":[…],…}}}}`
 * 也容忍少一层 `sync_result`/`bill` 的变体（上游改版时的降级路径）。
 */
export function normalizeSyncResult(body: unknown): SyncResult {
  const data = expectData(body, "bill/syncall");
  const wrapped = isObject(data["sync_result"]) ? data["sync_result"] : data;
  const bill = isObject(wrapped["bill"]) ? wrapped["bill"] : wrapped;
  return {
    newIds: idList(bill["new_ids"] ?? bill["newids"]),
    updateIds: idList(bill["update_ids"] ?? bill["updateids"]),
    delIds: idList(bill["del_ids"] ?? bill["delids"]),
    changeTotal: optIntField(bill, ["change_total", "changetotal"]) ?? 0,
    hasFailed: bill["has_failed"] === true || bill["hasfailed"] === true,
    raw: bill,
  };
}

/**
 * `currency/listv2` 的响应：`data` 是「币种代码 → 汇率对象」的字典。
 * 真机样例：`{"CNY":{"symbol":"CNY","name":"人民币","baseprice":"1.000000","pricetime":1793750401,…}}`
 */
export function normalizeCurrencyRates(body: unknown): CurrencyRate[] {
  const data = expectData(body, "currency/listv2");
  const out: CurrencyRate[] = [];
  const push = (symbol: string, raw: unknown): void => {
    if (!isObject(raw)) return;
    const price = Number(raw["baseprice"] ?? raw["basePrice"]);
    if (!Number.isFinite(price) || price <= 0) return;
    out.push({
      symbol: optStr(raw, ["symbol"], symbol).toUpperCase() || symbol.toUpperCase(),
      name: optStr(raw, ["name"], ""),
      basePrice: price,
      priceTime: optIntField(raw, ["pricetime", "priceTime"]) ?? 0,
    });
  };
  for (const [key, raw] of Object.entries(data)) {
    if (isObject(raw) && (raw["baseprice"] !== undefined || raw["basePrice"] !== undefined)) push(key, raw);
  }
  if (out.length === 0 && Array.isArray(data["list"])) {
    for (const raw of data["list"] as unknown[]) {
      if (isObject(raw)) push(optStr(raw, ["symbol"], ""), raw);
    }
  }
  return out;
}
