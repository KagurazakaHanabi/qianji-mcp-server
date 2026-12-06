/**
 * 本地镜像库（SQLite，Node 内置 node:sqlite，无原生依赖）。
 *
 * 存在意义：账单查询/统计走本地，不让模型去翻上游分页；上游挂了也能答。
 *
 * 类型约定：
 *   - 所有 id 以 TEXT 存（19 位 int64 超出 JS 安全整数，绝不能当 number）
 *   - 金额以 INTEGER 分存
 *   - 时间以 INTEGER Unix 秒存
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { calendarDateFormatter } from "./core/localtime.js";
import { BILL_TYPE } from "./core/protocol.js";
import type { ReceiptSource, StoredReceipt } from "./core/receipt.js";
import { nextBillId } from "./write/payload.js";
import { QianjiError } from "./core/errors.js";
import type { Asset, Bill, BillSummary, Book, Category } from "./core/types.js";

export interface BillRow extends Bill {
  /** 账单原币（来自 extra.curr.ss 或账户币种）。 */
  currency: string;
  cateName?: string;
  assetName?: string;
  bookName?: string;
  fromAccountId?: string;
  fromAccount?: string;
  toAccountId?: string;
  toAccount?: string;
  toAmount?: string;
  toCurrency?: string;
}

export interface BillQuery {
  bookId?: string;
  categoryBookIds?: string[];
  /** 只取某个币种的账单；判断不出来的账单归为「未标注」。 */
  currency?: string;
  /** 含边界。 */
  fromTime?: number;
  toTime?: number;
  types?: number[];
  cateId?: number;
  assetId?: number | string;
  /** 备注和分类名模糊匹配。 */
  keyword?: string;
  limit: number;
  cursor?: { time: number; id: string };
}

/** 写操作台账的一行。 */
export interface WriteLogRow {
  requestId: string;
  kind: string;
  billId: string;
  payloadHash?: string;
  inputHash?: string;
  bill?: BillSummary;
  changedFields?: string[];
  status: string;
  ack?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

export type StatDimension = "category" | "day" | "month" | "asset" | "type";

export interface StatBucket {
  key: string;
  label: string;
  /** 只有 expense / income 参与收支合计。 */
  kind: "expense" | "income" | "transfer" | "credit_repayment" | "other";
  /** 该分桶的币种（账单原币；判断不出来时为「未标注」）。 */
  currency: string;
  totalCents: number;
  count: number;
}

/** 按币种分开的合计：多币种账号绝不能把 CNY 和 JPY 直接相加。 */
export interface CurrencyTotals {
  expenseCents: number;
  incomeCents: number;
  count: number;
  excludedCount: number;
  excludedByType: ExcludedByType;
}

type ExcludedByType = { transfer: number; creditRepayment: number; other: number };
function emptyExcluded(): ExcludedByType {
  return { transfer: 0, creditRepayment: 0, other: 0 };
}

export interface StatResult {
  buckets: StatBucket[];
  /** 每个币种各自的收支合计——要报告总额请用这个，而不是下面的扁平字段。 */
  totalsByCurrency: Record<string, CurrencyTotals>;
  /** 结果里出现了一个以上币种时为 true：此时扁平字段只是「各币种简单相加」，没有经济意义。 */
  mixedCurrency: boolean;
  /** 兼容字段：所有币种的简单相加（mixedCurrency=false 时才可直接引用）。 */
  expenseCents: number;
  incomeCents: number;
  count: number;
  /** 被排除的类型（转账、报销等）的条数，避免用户以为数据少了。 */
  excludedCount: number;
  excludedByType: ExcludedByType;
}

/**
 * 账单币种的推导顺序（越靠前越可信）：
 *   1. extra.curr.ss —— 涉外/跨币种账单自带的源币种，最权威；
 *   2. 账户（assetid）的 currency —— 普通支出/收入；
 *   3. 转账和信用还款按转出账户原币展示；缺失时不能用转入币种标注转出金额。
 *   4. '未标注' —— 缺少可靠原币的历史账单。
 */
const CURRENCY_ACCOUNT_JOINS = `
      LEFT JOIN assets a  ON a.id = b.asset_id
      LEFT JOIN assets fa ON fa.id = json_extract(b.raw, '$.fromid')
      LEFT JOIN assets ta ON ta.id = json_extract(b.raw, '$.targetid')`;

const IS_TRANSFER = `b.type IN (${BILL_TYPE.TRANSFER}, ${BILL_TYPE.CREDIT_REPAYMENT})`;
const CURRENCY_EXPR = `COALESCE(NULLIF(json_extract(b.raw, '$.extra.curr.ss'), ''),
  CASE WHEN ${IS_TRANSFER} THEN NULLIF(json_extract(fa.raw, '$.currency'), '')
       ELSE COALESCE(NULLIF(json_extract(a.raw, '$.currency'), ''), NULLIF(json_extract(fa.raw, '$.currency'), ''), NULLIF(json_extract(ta.raw, '$.currency'), '')) END,
  '未标注')`;
const FROM_ID = "CAST(json_extract(b.raw, '$.fromid') AS TEXT)";
const TO_ID = "CAST(json_extract(b.raw, '$.targetid') AS TEXT)";
const ACCOUNT_FILTER = `((${IS_TRANSFER} AND (${FROM_ID} = ? OR ${TO_ID} = ?)) OR (NOT (${IS_TRANSFER}) AND b.asset_id = ?))`;
const TRANSFER_COLUMNS = `
  NULLIF(${FROM_ID}, '-1') AS from_id, NULLIF(${TO_ID}, '-1') AS to_id,
  COALESCE(NULLIF(json_extract(b.raw, '$.fromact'), ''), fa.name) AS from_name,
  COALESCE(NULLIF(json_extract(b.raw, '$.targetact'), ''), ta.name) AS to_name,
  NULLIF(json_extract(b.raw, '$.extra.curr.tv'), '') AS to_amount,
  COALESCE(NULLIF(json_extract(b.raw, '$.extra.curr.ts'), ''), NULLIF(json_extract(ta.raw, '$.currency'), '')) AS to_currency`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS books (
  -- 账本 id 可能是 19 位 int64，必须 TEXT
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT '',
  raw      TEXT
);

CREATE TABLE IF NOT EXISTS categories (
  id        INTEGER PRIMARY KEY,
  book_id   TEXT NOT NULL,
  name      TEXT NOT NULL,
  parent_id INTEGER,
  type      INTEGER NOT NULL,
  hidden    INTEGER NOT NULL DEFAULT 0,
  raw       TEXT
);

-- Shared category IDs can carry different names and parents in another book.
CREATE TABLE IF NOT EXISTS additional_book_categories (
  id INTEGER NOT NULL,
  book_id TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id INTEGER,
  type INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  raw TEXT,
  PRIMARY KEY(id, book_id)
);
CREATE VIEW IF NOT EXISTS book_categories AS
  SELECT id, book_id, name, parent_id, type, hidden, raw FROM categories
  UNION ALL
  SELECT id, book_id, name, parent_id, type, hidden, raw FROM additional_book_categories;

CREATE TABLE IF NOT EXISTS assets (
  id            INTEGER PRIMARY KEY,
  book_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  type          INTEGER,
  balance_cents INTEGER,
  archived      INTEGER NOT NULL DEFAULT 0,
  raw           TEXT
);

CREATE TABLE IF NOT EXISTS bills (
  id          TEXT PRIMARY KEY,
  book_id     TEXT NOT NULL,
  type        INTEGER NOT NULL,
  money_cents INTEGER NOT NULL,
  cate_id     INTEGER NOT NULL DEFAULT -1,
  asset_id    INTEGER NOT NULL DEFAULT -1,
  time        INTEGER NOT NULL,
  created_at  INTEGER,
  updated_at  INTEGER,
  remark      TEXT NOT NULL DEFAULT '',
  status      INTEGER NOT NULL DEFAULT 1,
  raw         TEXT
);

CREATE INDEX IF NOT EXISTS idx_bills_time ON bills(time DESC);
CREATE INDEX IF NOT EXISTS idx_bills_book_time ON bills(book_id, time DESC);
CREATE INDEX IF NOT EXISTS idx_bills_cate ON bills(cate_id);

CREATE TABLE IF NOT EXISTS sync_state (
  book_id      TEXT PRIMARY KEY,
  last_time    INTEGER NOT NULL DEFAULT 0,
  last_sync_at INTEGER,
  pages        INTEGER NOT NULL DEFAULT 0,
  bills_seen   INTEGER NOT NULL DEFAULT 0
);

-- 写操作台账：request_id 幂等 + 写入回执（applied/already_applied/unknown/failed）
CREATE TABLE IF NOT EXISTS write_log (
  request_id   TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  bill_id      TEXT NOT NULL,
  payload_hash TEXT,
  status       TEXT NOT NULL,
  ack          TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS write_context (
  request_id TEXT PRIMARY KEY REFERENCES write_log(request_id),
  input_hash TEXT NOT NULL,
  bill TEXT,
  changed_fields TEXT
);
CREATE TABLE IF NOT EXISTS receipt_sources (
  request_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  account_currency TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_write_log_bill ON write_log(bill_id, kind);
CREATE INDEX IF NOT EXISTS idx_write_log_created ON write_log(created_at DESC);
`;

export class Mirror {
  private readonly db: DatabaseSync;

  constructor(readonly path: string) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      this.db = new DatabaseSync(path);
      this.db.exec(SCHEMA);
    } catch (e) {
      throw new QianjiError({
        kind: "storage",
        message: `无法打开/初始化镜像库 ${path}: ${(e as Error).message}`,
        hint: "检查 QIANJI_DB 指向的目录是否可写。",
      });
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 已关闭 */
    }
  }

  /** 独立 SQLite 写锁只串行化同步任务；主库仍可记账、查询。进程退出时由 OS 释放。 */
  trySyncLock(): DatabaseSync | undefined {
    const lock = new DatabaseSync(this.path === ":memory:" ? this.path : this.path + ".sync.db");
    try {
      lock.exec("BEGIN IMMEDIATE");
      return lock;
    } catch (e) {
      lock.close();
      if ((e as { errcode?: number }).errcode === 5) return undefined; // SQLITE_BUSY
      throw e;
    }
  }

  // ------------------------------------------------------------ meta

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  bindAccount(email: string): void {
    const login = email.trim();
    const owner = "account:" + createHash("sha256").update(login).digest("hex");
    this.tx(() => {
      const bound = this.getMeta("account");
      if (bound === owner) return;
      if (bound !== undefined) {
        throw new QianjiError({ kind: "config", message: "该镜像已绑定其他钱迹账号，请为当前账号配置独立的 QIANJI_DB。" });
      }
      // 只有空镜像可以首次绑定账号。
      const populated = this.db.prepare(`
        SELECT EXISTS(SELECT 1 FROM bills UNION ALL SELECT 1 FROM books
          UNION ALL SELECT 1 FROM categories UNION ALL SELECT 1 FROM assets
          UNION ALL SELECT 1 FROM receipt_sources UNION ALL SELECT 1 FROM write_log UNION ALL SELECT 1 FROM sync_state) AS populated
      `).get()!;
      if (populated.populated) {
        throw new QianjiError({ kind: "config", message: "镜像包含数据但缺少账号归属记录，请检查 QIANJI_DB。" });
      }
      this.setMeta("account", owner);
    });
  }

  // ------------------------------------------------------------ 元数据

  upsertBooks(books: Book[]): void {
    const stmt = this.db.prepare(
      "INSERT INTO books(id, name, currency, raw) VALUES(?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET name = excluded.name, currency = excluded.currency, raw = excluded.raw",
    );
    this.tx(() => {
      for (const b of books) stmt.run(b.id, b.name, b.currency, JSON.stringify(b.raw ?? {}));
    });
  }

  listBooks(): Book[] {
    const rows = this.db.prepare("SELECT id, name, currency, raw FROM books ORDER BY id").all() as Array<{
      id: string;
      name: string;
      currency: string;
      raw: string | null;
    }>;
    return rows.map((r) => ({
      id: String(r.id),
      name: r.name,
      currency: r.currency,
      ...(r.raw ? { raw: safeJson(r.raw) } : {}),
    }));
  }

  upsertCategories(cats: Category[]): void {
    const columns = "(id, book_id, name, parent_id, type, hidden, raw) VALUES(?, ?, ?, ?, ?, ?, ?)";
    const update = "DO UPDATE SET name=excluded.name, parent_id=excluded.parent_id, type=excluded.type, hidden=excluded.hidden, raw=excluded.raw";
    const primary = this.db.prepare("INSERT INTO categories " + columns + " ON CONFLICT(id) " + update + " WHERE book_id=excluded.book_id");
    const other = this.db.prepare("INSERT INTO additional_book_categories " + columns + " ON CONFLICT(id, book_id) " + update);
    this.tx(() => {
      for (const c of cats) {
        const values = [c.id, c.bookId, c.name, c.parentId, c.type, c.hidden ? 1 : 0, JSON.stringify(c.raw ?? {})];
        if (!primary.run(...values).changes) other.run(...values);
      }
    });
  }

  listCategories(bookId?: string): Category[] {
    const sql =
      "SELECT id, book_id, name, parent_id, type, hidden, raw FROM book_categories" +
      (bookId === undefined ? " ORDER BY type, name" : " WHERE book_id = ? ORDER BY type, name");
    const rows = (bookId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(bookId)) as Array<{
      id: number;
      book_id: string;
      name: string;
      parent_id: number | null;
      type: number;
      hidden: number;
      raw: string | null;
    }>;
    return rows.map((r) => ({
      id: Number(r.id),
      bookId: String(r.book_id),
      name: r.name,
      parentId: r.parent_id === null ? null : Number(r.parent_id),
      type: (Number(r.type) === 1 ? 1 : 0) as 0 | 1,
      ...(Number(r.hidden) === 1 ? { hidden: true } : {}),
      ...(r.raw ? { raw: safeJson(r.raw) } : {}),
    }));
  }

  upsertAssets(assets: Asset[]): void {
    const stmt = this.db.prepare(
      "INSERT INTO assets(id, book_id, name, type, balance_cents, archived, raw) VALUES(?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET book_id = excluded.book_id, name = excluded.name, type = excluded.type, " +
        "balance_cents = excluded.balance_cents, archived = excluded.archived, raw = excluded.raw",
    );
    this.tx(() => {
      for (const a of assets) {
        stmt.run(
          a.id,
          a.bookId,
          a.name,
          a.type ?? null,
          a.balanceCents ?? null,
          a.raw?.["_archived"] ? 1 : 0,
          JSON.stringify(a.raw ?? {}),
        );
      }
    });
  }

  listAssets(bookId?: string): Asset[] {
    const sql =
      "SELECT id, book_id, name, type, balance_cents, archived, raw FROM assets" +
      (bookId === undefined ? " ORDER BY archived, name" : " WHERE book_id = ? ORDER BY archived, name");
    const rows = (bookId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(bookId)) as Array<{
      id: number;
      book_id: string;
      name: string;
      type: number | null;
      balance_cents: number | null;
      archived: number;
      raw: string | null;
    }>;
    return rows.map((r) => ({
      id: Number(r.id),
      bookId: String(r.book_id),
      name: r.name,
      ...(r.type === null ? {} : { type: Number(r.type) }),
      ...(r.balance_cents === null ? {} : { balanceCents: Number(r.balance_cents) }),
      ...(r.raw ? { raw: safeJson(r.raw) } : {}),
    }));
  }

  // ------------------------------------------------------------ 账单

  upsertBills(bills: Bill[]): number {
    if (bills.length === 0) return 0;
    const stmt = this.db.prepare(
      "INSERT INTO bills(id, book_id, type, money_cents, cate_id, asset_id, time, created_at, updated_at, remark, status, raw) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET book_id = excluded.book_id, type = excluded.type, money_cents = excluded.money_cents, " +
        "cate_id = excluded.cate_id, asset_id = excluded.asset_id, time = excluded.time, created_at = excluded.created_at, " +
        "updated_at = excluded.updated_at, remark = excluded.remark, status = excluded.status, raw = excluded.raw",
    );
    let n = 0;
    this.tx(() => {
      for (const b of bills) {
        stmt.run(
          b.id,
          b.bookId,
          b.type,
          b.moneyCents,
          b.cateId,
          b.assetId,
          b.time,
          b.createdAt ?? null,
          b.updatedAt ?? null,
          b.remark,
          b.status,
          JSON.stringify(b.raw ?? {}),
        );
        n += 1;
      }
    });
    return n;
  }

  /** 上游 deletes 列表：软删（status=0）而不是物理删，保留溯源能力。 */
  markDeleted(ids: string[]): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare("UPDATE bills SET status = 0 WHERE id = ?");
    let n = 0;
    this.tx(() => {
      for (const id of ids) {
        const r = stmt.run(id);
        if (Number(r.changes ?? 0) > 0) n += 1;
      }
    });
    return n;
  }

  /** 按 id 取一条账单（带分类/账户/币种），写后回读核对用。 */
  getBill(id: string): BillRow | undefined {
    const sql = `
      SELECT b.id, b.book_id, b.type, b.money_cents, b.cate_id, b.asset_id, b.time,
             b.created_at, b.updated_at, b.remark, b.status,
             ${CURRENCY_EXPR} AS currency, ${TRANSFER_COLUMNS},
             c.name AS cate_name, a.name AS asset_name, k.name AS book_name
      FROM bills b
      LEFT JOIN book_categories c ON c.id = b.cate_id AND c.book_id = b.book_id
      ${CURRENCY_ACCOUNT_JOINS}
      LEFT JOIN books k ON k.id = b.book_id
      WHERE b.id = ?`;
    const row = this.db.prepare(sql).get(id) as Record<string, unknown> | undefined;
    return row ? mapBillRow(row) : undefined;
  }

  /** 原始上游对象：编辑时要基于它合并字段，避免把没提到的字段清空。 */
  getBillRaw(id: string): Record<string, unknown> | undefined {
    const row = this.db.prepare("SELECT raw FROM bills WHERE id = ?").get(id) as
      | { raw?: string | null }
      | undefined;
    return row?.raw ? safeJson(row.raw) : undefined;
  }

  listBills(q: BillQuery): { rows: BillRow[]; nextCursor?: { time: number; id: string } } {
    const where: string[] = ["b.status = 1"];
    const params: Array<string | number> = [];

    if (q.bookId !== undefined) {
      where.push("b.book_id = ?");
      params.push(q.bookId);
    }
    if (q.categoryBookIds?.length) {
      where.push(`b.book_id IN (${q.categoryBookIds.map(() => "?").join(",")})`);
      params.push(...q.categoryBookIds);
    }
    if (q.currency !== undefined) {
      where.push(`${CURRENCY_EXPR} = ?`);
      params.push(q.currency);
    }
    if (q.fromTime !== undefined) {
      where.push("b.time >= ?");
      params.push(q.fromTime);
    }
    if (q.toTime !== undefined) {
      where.push("b.time <= ?");
      params.push(q.toTime);
    }
    if (q.types && q.types.length > 0) {
      where.push(`b.type IN (${q.types.map(() => "?").join(",")})`);
      params.push(...q.types);
    }
    if (q.cateId !== undefined) {
      where.push("b.cate_id = ?");
      params.push(q.cateId);
    }
    if (q.assetId !== undefined) {
      where.push(ACCOUNT_FILTER);
      params.push(String(q.assetId), String(q.assetId), q.assetId);
    }
    if (q.keyword) {
      where.push("(b.remark LIKE ? OR c.name LIKE ?)");
      const like = `%${q.keyword}%`;
      params.push(like, like);
    }
    if (q.cursor) {
      // 稳定的键集分页：时间倒序 + id 倒序作为并列时的次序。
      where.push("(b.time < ? OR (b.time = ? AND b.id < ?))");
      params.push(q.cursor.time, q.cursor.time, q.cursor.id);
    }

    const sql = `
      SELECT b.id, b.book_id, b.type, b.money_cents, b.cate_id, b.asset_id, b.time,
             b.created_at, b.updated_at, b.remark, b.status,
             ${CURRENCY_EXPR} AS currency, ${TRANSFER_COLUMNS},
             c.name AS cate_name, a.name AS asset_name, k.name AS book_name
      FROM bills b
      LEFT JOIN book_categories c ON c.id = b.cate_id AND c.book_id = b.book_id
      ${CURRENCY_ACCOUNT_JOINS}
      LEFT JOIN books k ON k.id = b.book_id
      WHERE ${where.join(" AND ")}
      ORDER BY b.time DESC, b.id DESC
      LIMIT ?`;
    params.push(q.limit + 1); // 多取一条判断还有没有下一页

    const raw = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const hasMore = raw.length > q.limit;
    const rows = (hasMore ? raw.slice(0, q.limit) : raw).map(mapBillRow);
    const last = rows[rows.length - 1];
    return {
      rows,
      ...(hasMore && last ? { nextCursor: { time: last.time, id: last.id } } : {}),
    };
  }

  /** 账单总条数/时间范围，用于 status 展示「缓存有多新」。 */
  billSummary(): { count: number; oldest?: number; newest?: number } {
    const row = this.db.prepare("SELECT COUNT(*) AS n, MIN(time) AS mn, MAX(time) AS mx FROM bills WHERE status = 1").get() as
      | { n: number; mn: number | null; mx: number | null }
      | undefined;
    return {
      count: Number(row?.n ?? 0),
      ...(row?.mn === null || row?.mn === undefined ? {} : { oldest: Number(row.mn) }),
      ...(row?.mx === null || row?.mx === undefined ? {} : { newest: Number(row.mx) }),
    };
  }

  aggregate(dimension: StatDimension, q: Omit<BillQuery, "limit" | "cursor"> & { basis?: "account" | "receipt" }): StatResult {
    const where: string[] = ["b.status = 1"];
    const params: Array<string | number> = [];
    if (q.bookId !== undefined) {
      where.push("b.book_id = ?");
      params.push(q.bookId);
    }
    const receiptBasis = q.basis === "receipt";
    const timeExpr = receiptBasis ? "rs.occurred_at" : "b.time";
    if (q.fromTime !== undefined) {
      where.push(timeExpr + " >= ?");
      params.push(q.fromTime);
    }
    if (q.toTime !== undefined) {
      where.push(timeExpr + " <= ?");
      params.push(q.toTime);
    }
    if (q.cateId !== undefined) {
      where.push("b.cate_id = ?");
      params.push(q.cateId);
    }
    if (q.assetId !== undefined) {
      where.push(ACCOUNT_FILTER);
      params.push(String(q.assetId), String(q.assetId), q.assetId);
    }
    const currencyExpr = receiptBasis ? "json_extract(rs.source, '$.receiptCurrency')" : CURRENCY_EXPR;
    if (q.currency !== undefined) {
      where.push(`${currencyExpr} = ?`);
      params.push(q.currency);
    }

    // 白名单列表达式，杜绝注入；kind 由 type 推导。
    // assets 的 join 恒定存在：既给 asset 维度取名字，也给币种推断用。
    const spec: Record<StatDimension, { expr: string; join: string; labelExpr: string }> = {
      category: { expr: "CAST(b.cate_id AS TEXT)", join: "LEFT JOIN book_categories c ON c.id = b.cate_id AND c.book_id = b.book_id", labelExpr: "COALESCE(c.name, '未分类')" },
      asset: { expr: "CAST(b.asset_id AS TEXT)", join: "", labelExpr: "COALESCE(a.name, '未关联账户')" },
      day: { expr: timeExpr, join: "", labelExpr: timeExpr },
      month: { expr: timeExpr, join: "", labelExpr: timeExpr },
      type: { expr: "CAST(b.type AS TEXT)", join: "", labelExpr: "CAST(b.type AS TEXT)" },
    };
    const s = spec[dimension];

    const sql = `
      SELECT ${s.expr} AS k, ${s.labelExpr} AS label, b.type AS t, ${currencyExpr} AS cur,
             SUM(${receiptBasis ? "rs.total_cents" : "b.money_cents"}) AS total, COUNT(*) AS n
      FROM bills b
      ${CURRENCY_ACCOUNT_JOINS}
      ${receiptBasis ? "JOIN write_log w ON w.bill_id=b.id AND w.kind='record_receipt' AND w.status='applied' JOIN receipt_sources rs USING(request_id)" : ""}
      ${s.join}
      WHERE ${where.join(" AND ")}
      GROUP BY k, label, b.type, cur
      ORDER BY cur, total DESC`;
    let rows = this.db.prepare(sql).all(...params) as Array<{
      k: string | number;
      label: string | null;
      t: number;
      cur: string;
      total: number;
      n: number;
    }>;

    // SQLite localtime 只支持宿主时区。按时间戳预聚合，再用用户时区合并日期，
    // 同一天同币种的带符号金额应先相加、再取绝对值。
    if (dimension === "day" || dimension === "month") {
      const formatter = calendarDateFormatter();
      const groups = new Map<string, (typeof rows)[number]>();
      for (const row of rows) {
        const date = formatter.format(Number(row.k) * 1000);
        const label = dimension === "day" ? date : date.slice(0, 7);
        const key = JSON.stringify([label, row.t, row.cur]);
        const group = groups.get(key);
        if (group) {
          group.total += row.total;
          group.n += row.n;
        } else {
          groups.set(key, { ...row, k: label, label });
        }
      }
      rows = [...groups.values()].sort((a, b) => a.cur.localeCompare(b.cur) || b.total - a.total);
    }

    const buckets: StatBucket[] = [];
    const totalsByCurrency: Record<string, CurrencyTotals> = {};
    let expenseCents = 0;
    let incomeCents = 0;
    let count = 0;
    let excludedCount = 0;
    const excludedByType = emptyExcluded();

    for (const r of rows) {
      const kind = kindOf(Number(r.t));
      const totalCents = Math.abs(Number(r.total));
      const n = Number(r.n);
      const cur = String(r.cur ?? "未标注");
      const bucket = (totalsByCurrency[cur] ??= { expenseCents: 0, incomeCents: 0, count: 0, excludedCount: 0, excludedByType: emptyExcluded() });

      if (kind === "expense") {
        expenseCents += totalCents;
        bucket.expenseCents += totalCents;
      } else if (kind === "income") {
        incomeCents += totalCents;
        bucket.incomeCents += totalCents;
      } else {
        excludedCount += n;
        bucket.excludedCount += n;
        const reason = kind === "credit_repayment" ? "creditRepayment" : kind;
        excludedByType[reason] += n;
        bucket.excludedByType[reason] += n;
      }
      count += n;
      bucket.count += n;
      // 非 type 维度的分桶只展示收支，避免转账/还款/其他流水产生虚假的“未分类”或“未关联账户”桶；
      // 被排除流水已在 excludedCount / excludedByType 中统计，查看全量类型用 dimension="type"。
      if (dimension !== "type" && kind !== "expense" && kind !== "income") continue;

      buckets.push({
        key: String(r.k),
        label: String(r.label ?? r.k),
        kind,
        currency: cur,
        totalCents,
        count: n,
      });
    }

    const currencies = Object.keys(totalsByCurrency);
    return {
      buckets,
      totalsByCurrency,
      mixedCurrency: currencies.length > 1,
      expenseCents,
      incomeCents,
      count,
      excludedCount,
      excludedByType,
    };
  }

  // ------------------------------------------------------------ 同步水位

  getWatermark(bookId: string): number {
    const row = this.db.prepare("SELECT last_time FROM sync_state WHERE book_id = ?").get(bookId) as
      | { last_time: number }
      | undefined;
    return row ? Number(row.last_time) : 0;
  }

  lastSyncAt(bookId: string): number | undefined {
    const row = this.db.prepare("SELECT last_sync_at FROM sync_state WHERE book_id = ?").get(bookId) as
      | { last_sync_at: number | null }
      | undefined;
    return row?.last_sync_at === null || row?.last_sync_at === undefined ? undefined : Number(row.last_sync_at);
  }

  recordSync(bookId: string, lastTime: number, pages: number, billsSeen: number): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        "INSERT INTO sync_state(book_id, last_time, last_sync_at, pages, bills_seen) VALUES(?, ?, ?, ?, ?) " +
          "ON CONFLICT(book_id) DO UPDATE SET " +
          "last_time = MAX(sync_state.last_time, excluded.last_time), last_sync_at = excluded.last_sync_at, " +
          "pages = sync_state.pages + excluded.pages, bills_seen = excluded.bills_seen",
      )
      .run(bookId, lastTime, now, pages, billsSeen);
  }

  /**
   * 排障用：取最近的账单原始 JSON（不进入任何 MCP 工具输出）。
   * 只给 verify:live 的外币诊断用，避免把 raw 塞进正常查询路径。
   */
  recentBillRaw(limit: number): Array<{ bookId: string; raw: Record<string, unknown> }> {
    const rows = this.db
      .prepare("SELECT book_id, raw FROM bills WHERE status = 1 ORDER BY time DESC LIMIT ?")
      .all(limit) as Array<{ book_id: string | null; raw: string | null }>;
    return rows.map((r) => ({
      bookId: String(r.book_id ?? "-1"),
      raw: r.raw === null ? {} : safeJson(r.raw),
    }));
  }

  // ------------------------------------------------------------ 写台账

  getWriteLog(requestId: string): WriteLogRow | undefined {
    const row = this.db
      .prepare(
        "SELECT request_id, kind, bill_id, payload_hash, status, ack, attempts, created_at, updated_at, " +
          "input_hash, bill, changed_fields FROM write_log LEFT JOIN write_context USING(request_id) WHERE request_id = ?",
      )
      .get(requestId) as Record<string, unknown> | undefined;
    return row ? mapWriteLog(row) : undefined;
  }

  allocateBillId(): string {
    return this.tx(() => {
      const id = nextBillId(this.getMeta("last_allocated_bill_id"));
      this.setMeta("last_allocated_bill_id", id);
      return id;
    });
  }

  receiptSource(requestId: string): StoredReceipt | undefined {
    const row = this.db.prepare("SELECT * FROM receipt_sources WHERE request_id=?").get(requestId);
    if (!row) return undefined;
    return { source: JSON.parse(String(row.source)), totalCents: Number(row.total_cents), occurredAtSeconds: Number(row.occurred_at),
      accountCurrency: row.account_currency as StoredReceipt["accountCurrency"], createdAt: Number(row.created_at) };
  }

  originalReceipt(billId: string): ReceiptSource | undefined {
    const row = this.db.prepare("SELECT source FROM receipt_sources JOIN write_log USING(request_id) WHERE bill_id=? AND kind='record_receipt'").get(billId);
    return row && JSON.parse(String(row.source));
  }

  pendingReceiptIds(limit: number): string[] {
    return this.db.prepare("SELECT request_id FROM receipt_sources WHERE NOT EXISTS (SELECT 1 FROM write_log WHERE write_log.request_id=receipt_sources.request_id) ORDER BY created_at DESC LIMIT ?")
      .all(limit).map(row => String(row.request_id));
  }

  reserveReceipt(requestId: string, receipt: StoredReceipt): void {
    this.tx(() => {
      const log = this.getWriteLog(requestId);
      if (log && log.kind !== "record_receipt") throw this.keyConflict();
      this.saveReceiptSource(requestId, receipt);
    });
  }

  private keyConflict() {
    return new QianjiError({ kind: "invalid", code: "request_id_conflict", message: "该操作键已用于另一笔操作或不同参数。" });
  }

  private saveReceiptSource(requestId: string, receipt: StoredReceipt): void {
    const source = JSON.stringify(receipt.source);
    this.db.prepare("INSERT OR IGNORE INTO receipt_sources VALUES(?,?,?,?,?,?)")
      .run(requestId, source, receipt.accountCurrency, receipt.totalCents, receipt.occurredAtSeconds, receipt.createdAt);
    const saved = this.receiptSource(requestId)!;
    if (JSON.stringify(saved.source) !== source || saved.accountCurrency !== receipt.accountCurrency) throw this.keyConflict();
  }

  claimWrite(requestId: string, kind: string, billId: string, payloadHash: string, inputHash: string, bill?: BillSummary, changedFields?: string[], receipt?: StoredReceipt): { claimed: boolean; log: WriteLogRow } {
    return this.tx(() => {
      const existing = this.getWriteLog(requestId);
      if (receipt) this.saveReceiptSource(requestId, receipt);
      else if (this.receiptSource(requestId)) throw this.keyConflict();
      if (existing) this.checkWriteIntent(existing, kind, inputHash);
      const now = Math.floor(Date.now() / 1000);
      const result = this.db.prepare(`
        INSERT INTO write_log(request_id, kind, bill_id, payload_hash, status, attempts, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)
        ON CONFLICT(request_id) DO UPDATE SET kind = excluded.kind, bill_id = excluded.bill_id,
          payload_hash = excluded.payload_hash, status = 'pending', attempts = write_log.attempts + 1,
          ack = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at
        WHERE write_log.status = 'failed'
      `).run(requestId, kind, billId, payloadHash, now, now);
      if (Number(result.changes) === 1) {
        this.db.prepare("INSERT OR REPLACE INTO write_context(request_id, input_hash, bill, changed_fields) VALUES(?,?,?,?)")
          .run(requestId, inputHash, bill ? JSON.stringify(bill) : null, changedFields ? JSON.stringify(changedFields) : null);
      }
      return { claimed: Number(result.changes) === 1, log: this.getWriteLog(requestId)! };
    });
  }

  checkWriteIntent(log: WriteLogRow, kind: string, inputHash: string): void {
    if (!log.inputHash) {
      throw new QianjiError({ kind: "invalid", code: "request_id_unverifiable",
        message: "该历史回执未保存原始参数，无法核对本次重试。", hint: "使用原 requestId 调 qianji_get_write 核对。" });
    }
    if (log.kind !== kind || log.inputHash !== inputHash) {
      throw new QianjiError({ kind: "invalid", code: "request_id_conflict", message: "该 requestId 已用于不同的操作或参数，本次未写入。" });
    }
  }

  finishWrite(log: WriteLogRow, status: string, ack?: string): WriteLogRow {
    return this.tx(() => {
      this.db.prepare(`
        UPDATE write_log SET status = ?, ack = ?, updated_at = ?
        WHERE request_id = ? AND attempts = ? AND status IN ('pending', 'unknown')
      `).run(status, ack ?? null, Math.floor(Date.now() / 1000), log.requestId, log.attempts);
      return this.getWriteLog(log.requestId)!;
    });
  }

  listWriteLogs(limit: number): WriteLogRow[] {
    const rows = this.db
      .prepare(
        "SELECT request_id, kind, bill_id, payload_hash, status, ack, attempts, created_at, updated_at, " +
          "input_hash, bill, changed_fields FROM write_log LEFT JOIN write_context USING(request_id) ORDER BY created_at DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapWriteLog);
  }

  // ------------------------------------------------------------ 事务

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

function kindOf(t: number): StatBucket["kind"] {
  if (t === 0) return "expense";
  if (t === 1) return "income";
  if (t === BILL_TYPE.TRANSFER) return "transfer";
  if (t === BILL_TYPE.CREDIT_REPAYMENT) return "credit_repayment";
  return "other";
}

function mapBillRow(r: Record<string, unknown>): BillRow {
  const type = Number(r["type"]);
  const transfer = type === BILL_TYPE.TRANSFER || type === BILL_TYPE.CREDIT_REPAYMENT;
  return {
    id: String(r["id"]),
    bookId: String(r["book_id"]),
    currency: String(r["currency"] ?? "未标注"),
    type,
    ...(transfer && {
      fromAccountId: positiveId(r.from_id),
      toAccountId: positiveId(r.to_id),
      fromAccount: r.from_name == null ? undefined : String(r.from_name),
      toAccount: r.to_name == null ? undefined : String(r.to_name),
      toAmount: r.to_amount == null ? undefined : String(r.to_amount),
      toCurrency: r.to_currency == null ? undefined : String(r.to_currency),
    }),
    moneyCents: Number(r["money_cents"]),
    cateId: Number(r["cate_id"]),
    assetId: Number(r["asset_id"]),
    time: Number(r["time"]),
    ...(r["created_at"] === null || r["created_at"] === undefined ? {} : { createdAt: Number(r["created_at"]) }),
    ...(r["updated_at"] === null || r["updated_at"] === undefined ? {} : { updatedAt: Number(r["updated_at"]) }),
    remark: String(r["remark"] ?? ""),
    status: Number(r["status"]),
    ...(r["cate_name"] === null || r["cate_name"] === undefined ? {} : { cateName: String(r["cate_name"]) }),
    ...(r["asset_name"] === null || r["asset_name"] === undefined ? {} : { assetName: String(r["asset_name"]) }),
    ...(r["book_name"] === null || r["book_name"] === undefined ? {} : { bookName: String(r["book_name"]) }),
  };
}

function positiveId(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v);
  return /^\d+$/.test(s) ? s : undefined;
}

function mapWriteLog(r: Record<string, unknown>): WriteLogRow {
  return {
    requestId: String(r["request_id"]),
    kind: String(r["kind"]),
    billId: String(r["bill_id"]),
    ...(r["payload_hash"] === null || r["payload_hash"] === undefined
      ? {}
      : { payloadHash: String(r["payload_hash"]) }),
    inputHash: r.input_hash == null ? undefined : String(r.input_hash),
    bill: r.bill == null ? undefined : JSON.parse(String(r.bill)),
    changedFields: r.changed_fields == null ? undefined : JSON.parse(String(r.changed_fields)),
    status: String(r["status"]),
    ...(r["ack"] === null || r["ack"] === undefined ? {} : { ack: String(r["ack"]) }),
    attempts: Number(r["attempts"] ?? 0),
    createdAt: Number(r["created_at"] ?? 0),
    updatedAt: Number(r["updated_at"] ?? 0),
  };
}

function safeJson(text: string): Record<string, unknown> {  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
