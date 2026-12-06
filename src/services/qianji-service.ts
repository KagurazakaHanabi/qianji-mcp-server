/**
 * 业务服务层：工具能做的所有事情都在这里，MCP 层只负责参数校验和序列化。
 *
 * 关键约定：
 *   - 读一律读本地镜像（mirror），联网更新走显式 sync；
 *   - 首次使用（镜像为空）自动补一次全量同步，避免用户看到空数据还以为坏了；
 *   - 上游没有统计接口，所有统计都在本地 SQL 里聚合。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { convertAmount } from "../core/currency.js";
import { supportedCurrency } from "../core/receipt.js";
import type { Config } from "../config.js";
import { QianjiError, toQianjiError } from "../core/errors.js";
import { describeTimeZone, timeZoneName, zoneOffsetSeconds } from "../core/localtime.js";
import { BOOK_DEFAULT, PROTOCOL_IMPL_VERSION, SIGN_ALGO_VERSION } from "../core/protocol.js";
import type { Asset, Book, Category, LoginResult, ProbeResult } from "../core/types.js";
import { Mirror, type BillQuery, type BillRow, type StatDimension, type StatResult } from "../mirror.js";
import type { QianjiPort } from "../ports/qianji-port.js";

export interface SyncOptions {
  /** 只同步指定账本；不传则同步全部（上游 bookid=-1 一次走遍所有书）。 */
  bookIds?: number[];
  /** true 时把 lasttimes 全部置 0，重新全量拉取。 */
  full?: boolean;
  /** 安全阀，防止上游 hasmore 永远为 1 时无限翻页。 */
  maxPages?: number;
  /** 是否顺带刷新账本/分类/账户目录。 */
  refreshCatalogs?: boolean;
}

export interface SyncSummary {
  loggedInAs: string;
  bookCandidates: number;
  pages: number;
  billsSeen: number;
  billsDeleted: number;
  categoriesSeen: number;
  /** 是否有页数被 maxPages 截断。 */
  truncated: boolean;
  watermarks: Record<string, number>;
  catalogs: { books: number; categories: number; assets: number };
  tookMs: number;
}

export interface StatusReport {
  ok: boolean;
  baseUrl: string;
  /** 是否用了同地区备用线路（自动回退后 baseUrl 会和配置的首选不同）。 */
  baseUrls: string[];
  /** 官方客户端「地区」设置对应的取值。 */
  region: string;
  /** 官方客户端「网络线路」设置对应的取值。 */
  line: string;
  /** 生效的本地时区：默认系统时区，QIANJI_TZ 可覆盖。字符串时间按它解释。 */
  timeZone: string;
  /** 当前 UTC 偏移（秒，东为正，东京 = 32400）。 */
  utcOffsetSeconds: number;
  clientProfile: string;
  signAlgoVersion: string;
  protocolImplVersion: string;
  dbPath: string;
  authenticated: boolean;
  defaultBookId: string;
  loginStatus: "verified" | "unchecked";
  sync?: Progress;
  catalogsReady: boolean;
  catalogs?: CatalogState;
  limitHints: string[];
  mirror: {
    books: number;
    categories: number;
    assets: number;
    bills: number;
    oldestBillTime?: number;
    newestBillTime?: number;
    lastSyncAt?: number;
    initialSyncComplete: boolean;
  };
}

interface SyncState {
  lastTimes: Record<string, number>;
  pageOffset: number;
  pageSign: string;
}

type Phase = "login" | "catalogs" | "bills" | "complete" | "truncated" | "failed";
interface CatalogState {
  books: string[];
  accounts: boolean;
  categoryBooks: string[];
}
export interface CatalogNeed { accounts?: boolean; categories?: string | true }

function ready(state: CatalogState | undefined, need: CatalogNeed) {
  if (!state || (need.accounts && !state.accounts)) return false;
  if (need.categories === true) return state.books.every(id => state.categoryBooks.includes(id));
  return !need.categories || !state.books.includes(need.categories) || state.categoryBooks.includes(need.categories);
}
interface Progress {
  jobId: string;
  phase: Phase;
  pages: number;
  billsSeen: number;
  billsDeleted: number;
  lastProgressAt: string;
  durationsMs: Partial<Record<"login" | "catalogs" | "bills", number>>;
  error?: string;
  catalogError?: string;
}

function running(p: Progress) {
  return p.phase === "login" || p.phase === "catalogs" || p.phase === "bills";
}

function syncing(p?: Progress, message = "镜像同步中，本次操作尚未执行。") {
  return new QianjiError({ kind: "upstream", code: "syncing", message,
    hint: "按 retryAfterMs 查询 qianji_status；就绪后重试原调用，写入复用原 requestId。",
    details: { status: "syncing", jobId: p?.jobId, retryAfterMs: 2000,
      nextCall: { name: "qianji_status", arguments: {} } } });
}

const DEFAULT_MAX_PAGES = 200;
export const PAGE_HARD_CAP = 2000;

export class QianjiService {
  private loginHistory: LoginResult | undefined;
  private active?: {
    options: SyncOptions; progress: Progress; lock: DatabaseSync;
    catalogs: Promise<void>; done: Promise<SyncSummary>;
  };
  private closed = false;

  constructor(
    private readonly cfg: Config,
    private readonly port: QianjiPort,
    readonly mirror: Mirror,
    private readonly syncWaitMs = 15_000,
  ) {
    mirror.bindAccount(cfg.email);
  }

  get defaultBookId(): string { return this.cfg.defaultBookId; }

  // ------------------------------------------------------------ 登录

  async ensureLogin(): Promise<LoginResult> {
    if (this.port.isAuthenticated() && this.loginHistory) return this.loginHistory;
    const res = await this.port.login();
    this.loginHistory = res;
    return res;
  }

  // ------------------------------------------------------------ 状态 / 探测

  async status(): Promise<StatusReport> {
    const summary = this.mirror.billSummary();
    const books = this.mirror.listBooks();
    const cats = this.mirror.listCategories();
    const assets = this.mirror.listAssets();
    const newest = summary.newest;
    const lastSync = this.mirror.lastSyncAt(BOOK_DEFAULT);

    const catalogs = this.catalogState();
    return {
      ok: true,
      sync: this.readProgress(),
      catalogsReady: ready(catalogs, { accounts: true, categories: true }),
      catalogs,
      baseUrl: this.cfg.baseUrl,
      baseUrls: this.cfg.baseUrls,
      region: this.cfg.region,
      line: this.cfg.line,
      timeZone: timeZoneName(),
      utcOffsetSeconds: zoneOffsetSeconds(),
      clientProfile: this.cfg.profile.id,
      signAlgoVersion: SIGN_ALGO_VERSION,
      protocolImplVersion: PROTOCOL_IMPL_VERSION,
      dbPath: this.cfg.dbPath,
      defaultBookId: this.defaultBookId,
      loginStatus: this.port.isAuthenticated() ? "verified" : "unchecked",
      authenticated: this.port.isAuthenticated(),
      limitHints: [
        "只读工具（status/probe/sync/list/stats）只调用登录、账本/分类/账户列表、同步拉取，不写账单；写入必须显式调用写工具。",
        `amount 按账户原币展示和输入；仅 *Cents 字段等于原币金额乘以 100。`,
        "账单 id 与账本 id 都可能是 19 位整数，超过 JS 安全整数范围，因此全程是字符串。",
        "金额是账单原币；多币种统计按币种分开（totalsByCurrency），不做跨币种相加。",
        `当前线路 region=${this.cfg.region} line=${this.cfg.line}；读请求连接失败会自动换同地区备用线（写请求不会）。`,
        `时间字符串（如「2026-11-15 02:04」）按 ${describeTimeZone()} 解释；部署机时区与本地不一致时用 QIANJI_TZ 覆盖。`,
      ],
      mirror: {
        books: books.length,
        categories: new Set(cats.map(c => c.id)).size,
        assets: assets.length,
        bills: summary.count,
        initialSyncComplete: this.initialSyncComplete(),
        ...(summary.oldest === undefined ? {} : { oldestBillTime: summary.oldest }),
        ...(newest === undefined ? {} : { newestBillTime: newest }),
        ...(lastSync === undefined ? {} : { lastSyncAt: lastSync }),
      },
    };
  }

  async probe(options: { withCredentials?: boolean } = {}): Promise<ProbeResult> {
    return this.port.probe(options);
  }

  // ------------------------------------------------------------ 同步

  private readProgress(): Progress | undefined {
    if (this.active) return this.active.progress;
    const raw = this.mirror.getMeta("sync_job");
    if (!raw) return undefined;
    const progress: Progress = JSON.parse(raw);
    if (!running(progress)) return progress;
    const lock = this.mirror.trySyncLock();
    if (lock) {
      try {
        // 获取锁以后重读，避免覆盖刚完成的另一个进程的结果。
        const latest: Progress = JSON.parse(this.mirror.getMeta("sync_job")!);
        if (running(latest)) {
          latest.phase = "failed";
          latest.error = "上次同步进程已退出；重试原调用可重新同步。";
          this.saveProgress(latest);
        }
        return latest;
      } finally { lock.close(); }
    }
    return progress;
  }

  private saveProgress(p: Progress) {
    p.lastProgressAt = new Date().toISOString();
    this.mirror.setMeta("sync_job", JSON.stringify(p));
  }

  private start(options: SyncOptions = {}) {
    if (this.active) return this.active;
    const lock = this.mirror.trySyncLock();
    if (!lock) throw syncing(this.readProgress());
    const started = Date.now();
    const progress: Progress = { jobId: randomUUID(), phase: "login", pages: 0, billsSeen: 0, billsDeleted: 0,
      lastProgressAt: new Date(started).toISOString(), durationsMs: {} };
    try { this.saveProgress(progress); } catch (e) { lock.close(); throw e; }
    let phaseStarted = started;
    const phase = (next: Phase) => {
      if (this.closed) throw new Error("同步服务已关闭");
      const prev = progress.phase;
      const now = Date.now();
      if (prev === "login" || prev === "catalogs" || prev === "bills") progress.durationsMs[prev] = now - phaseStarted;
      phaseStarted = now;
      progress.phase = next;
      this.saveProgress(progress);
    };
    const prepared = (async () => {
      const login = await this.ensureLogin();
      phase("catalogs");
      const books = await this.refreshBooks(login);
      const ids = books.map(b => b.id);
      let catalogs = { books: ids.length, categories: 0, assets: 0 };
      if (options.refreshCatalogs !== false) {
        try {
          await this.refreshCatalogs(ids);
        } catch (e) {
          if (this.closed) throw e;
          const error = toQianjiError(e);
          progress.catalogError = error.message;
          if (error.kind === "auth" || error.kind === "storage") throw e;
        }
        catalogs = { books: ids.length, categories: new Set(this.mirror.listCategories().map(c => c.id)).size,
          assets: this.mirror.listAssets().length };
      }
      phase("bills");
      return { login, ids, catalogs };
    })();
    const catalogs = prepared.then(() => {});
    const done = prepared.then(({ login, ids, catalogs }) =>
      this.pullPages(options, login, ids, catalogs, progress, started)
    ).then(summary => {
      phase(summary.truncated ? "truncated" : "complete");
      return summary;
    }).catch(e => {
      if (!this.closed) {
        progress.error = toQianjiError(e).message;
        phase("failed");
      }
      throw e;
    }).finally(() => {
      if (!this.closed) lock.close();
      this.active = undefined;
    });
    // 两个阶段可各自被等待；调用方超时或只等目录时，后台失败仍通过状态公开。
    void catalogs.catch(() => {});
    void done.catch(() => {});
    this.active = { options, progress, lock, catalogs, done };
    return this.active;
  }

  private explicitSync(options: SyncOptions) {
    const job = this.start(options);
    if ((this.initialSyncComplete() && !!options.full !== !!job.options.full)
        || clampPages(options.maxPages) !== clampPages(job.options.maxPages)
        || (options.refreshCatalogs !== false) !== (job.options.refreshCatalogs !== false)) {
      throw syncing(job.progress, "另一组参数的同步正在进行；完成后重新提交本次同步。");
    }
    return job.done;
  }

  async sync(options: SyncOptions = {}): Promise<SyncSummary> {
    return this.explicitSync(options);
  }

  async syncForTool(options: SyncOptions) {
    const work = this.explicitSync(options);
    try {
      return await this.waitBriefly(work);
    } catch (e) {
      if (e instanceof QianjiError && e.code === "syncing" && this.active) {
        return { syncing: true as const, ...this.active.progress };
      }
      throw e;
    }
  }

  private async waitBriefly<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(syncing(this.active?.progress)), this.syncWaitMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  private async pullPages(options: SyncOptions, login: LoginResult, knownBookIds: string[],
    catalogStats: SyncSummary["catalogs"], progress: Progress, started: number): Promise<SyncSummary> {
    const maxPages = clampPages(options.maxPages);

    // 3) 账单 diff 流：单流、服务端分页。
    // 整轮翻页期间 lasttimes 保持为开始时的那一份：分页游标由服务端的
    // pageoffset/pagesign 驱动，中途推进 lasttimes 没有好处，反而让「翻到一半失败」
    // 时的恢复点变得不可信。
    const lastTimes = this.buildLastTimes(knownBookIds, options.full === true || !this.initialSyncComplete());
    let state: SyncState = { lastTimes, pageOffset: 0, pageSign: "" };

    let pages = 0;
    let billsSeen = 0;
    let billsDeleted = 0;
    let categoriesSeen = 0;
    let truncated = false;
    let completed = false;
    let finalBookId: string | undefined;
    let finalLastTimes: Record<string, number> | undefined;

    while (pages < maxPages) {
      const page = await this.port.syncPull({
        bookId: BOOK_DEFAULT,
        lastTimes: state.lastTimes,
        pageOffset: state.pageOffset,
        pageSign: state.pageSign,
      }, { retryPage: true });
      if (this.closed) throw new Error("同步服务已关闭");
      pages += 1;

      const upserted = this.mirror.upsertBills(page.bills);
      billsSeen += upserted;
      if (page.categories.length > 0) this.mirror.upsertCategories(page.categories);
      categoriesSeen += page.categories.length;
      if (page.deletedBillIds.length > 0) {
        billsDeleted += this.mirror.markDeleted(page.deletedBillIds);
      }
      Object.assign(progress, { pages, billsSeen, billsDeleted });
      this.saveProgress(progress);

      finalBookId = page.bookId;
      finalLastTimes = this.mergeLastTimes(finalLastTimes ?? lastTimes, page.serverLastTimes);

      if (!page.hasMore) {
        completed = true;
        break;
      }

      state = { lastTimes, pageOffset: page.nextOffset, pageSign: page.nextPageSign };
    }

    if (!completed) truncated = true;

    // 只有整轮翻完才推进水位。中途失败/截断时保留旧水位，下次从原处重拉
    // （upsert 幂等），否则可能跳过后续页里时间较早的记录，造成永久漏账。
    if (completed && finalLastTimes) {
      this.advanceWatermarks(finalBookId ?? BOOK_DEFAULT, finalLastTimes, pages, billsSeen);
      this.mirror.setMeta("initial_sync_complete", "1");
    }

    const tookMs = Date.now() - started;
    return {
      loggedInAs: login.email,
      bookCandidates: knownBookIds.length,
      pages,
      billsSeen,
      billsDeleted,
      categoriesSeen,
      truncated,
      watermarks: this.currentWatermarks(knownBookIds),
      catalogs: catalogStats,
      tookMs,
    };
  }

  private initialSyncComplete(): boolean {
    return this.mirror.getMeta("initial_sync_complete") === "1";
  }

  async ensureSynced(): Promise<void> {
    if (this.initialSyncComplete()) return;
    const result = await this.waitBriefly(this.start().done);
    if (result.truncated) {
      throw new QianjiError({
        kind: "upstream",
        message: `首次同步在第 ${result.pages} 页被截断，镜像仍不完整。`,
        hint: `请调用 qianji_sync 并增大 maxPages（上限 ${PAGE_HARD_CAP}），完成后再查询。`,
      });
    }
  }

  private catalogState(): CatalogState | undefined {
    const raw = this.mirror.getMeta("catalog_state");
    return raw ? JSON.parse(raw) : undefined;
  }

  async ensureCatalogs(need: CatalogNeed): Promise<void> {
    if (ready(this.catalogState(), need)) return;
    const job = this.start();
    try { await this.waitBriefly(job.catalogs); }
    catch (e) {
      if (e instanceof QianjiError && e.code === "syncing" && ready(this.catalogState(), need)) return;
      throw e;
    }
    if (!ready(this.catalogState(), need)) throw new QianjiError({ kind: "upstream", code: "catalog_unavailable",
      message: job.progress.catalogError ?? "本轮未刷新所需目录。", hint: "稍后重试原调用。" });
  }

  private async refreshBooks(login: LoginResult): Promise<Book[]> {
    const fromLogin = login.books;
    const remote = fromLogin.length > 0 ? fromLogin : await this.port.bookList();
    if (this.closed) throw new Error("同步服务已关闭");
    if (remote.length > 0) this.mirror.upsertBooks(remote);
    const local = this.mirror.listBooks();
    return local.length > 0 ? local : remote;
  }

  private async refreshCatalogs(bookIds: string[]): Promise<void> {
    const state: CatalogState = { books: bookIds, accounts: false, categoryBooks: [] };
    const publish = () => this.mirror.setMeta("catalog_state", JSON.stringify(state));
    publish();
    const errors: QianjiError[] = [];
    const load = async <T>(fetch: Promise<T>, store: (rows: T) => void) => {
      let rows: T;
      try { rows = await fetch; }
      catch (e) { errors.push(toQianjiError(e)); return; }
      if (this.closed) throw new Error("同步服务已关闭");
      try {
        store(rows);
        publish();
      } catch (e) {
        errors.push(new QianjiError({ kind: "storage", message: "目录保存失败：" + toQianjiError(e).message }));
      }
    };
    // asset/list 只按 status 取全账号数据。保留原有本地映射，整轮只拉一次。
    const accounts = load(this.port.assetList(bookIds.at(-1) ?? BOOK_DEFAULT), assets => {
      this.mirror.upsertAssets(assets);
      state.accounts = true;
    });
    const categories = async () => {
      for (let i = 0; i < bookIds.length; i += 2) {
        await Promise.all(bookIds.slice(i, i + 2).map(id => load(this.port.categoryList(id), rows => {
          this.mirror.upsertCategories(rows);
          state.categoryBooks.push(id);
        })));
      }
    };
    await Promise.all([accounts, categories()]);
    if (errors.length) throw errors.find(e => e.kind === "auth" || e.kind === "storage") ?? errors[0];
  }

  private buildLastTimes(bookIds: string[], full: boolean): Record<string, number> {
    const out: Record<string, number> = {};
    const ids = new Set<string>([...bookIds, BOOK_DEFAULT]);
    for (const id of ids) {
      out[id] = full ? 0 : this.mirror.getWatermark(id);
    }
    return out;
  }

  private mergeLastTimes(current: Record<string, number>, server?: Record<string, number>): Record<string, number> {
    const out: Record<string, number> = { ...current };
    if (server) {
      for (const [k, v] of Object.entries(server)) {
        if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(out[k] ?? 0, v);
      }
    }
    return out;
  }

  private advanceWatermarks(bookId: string, server: Record<string, number>, pages: number, billsSeen: number): void {
    for (const [k, v] of Object.entries(server)) {
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      // 账本 id 可能是 19 位 int64：直接用字符串键，绝不转 number。
      this.mirror.recordSync(k, v, 0, 0);
    }
    this.mirror.recordSync(bookId, 0, pages, billsSeen);
  }

  private currentWatermarks(bookIds: string[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of bookIds) out[id] = this.mirror.getWatermark(id);
    return out;
  }

  // ------------------------------------------------------------ 查询

  async listBills(q: BillQuery & { categoryName?: string; categoryId?: string }): Promise<{
    bills: BillRow[];
    nextCursor?: string;
    totalHint: string;
  }> {
    await this.ensureSynced();
    if (q.categoryId !== undefined || q.categoryName) await this.ensureCatalogs({ categories: q.bookId ?? true });
    let cateId = q.cateId;
    let categoryBookIds: string[] | undefined;
    if (q.categoryId !== undefined) {
      const category = this.mirror.listCategories(q.bookId).find(c => String(c.id) === q.categoryId);
      if (!category) throw new QianjiError({ kind: "not_found", message: "找不到分类 ID：" + q.categoryId });
      cateId = category.id;
    }
    if (cateId === undefined && q.categoryName) {
      const cats = this.mirror.listCategories(q.bookId);
      const exact = cats.filter(c => c.name === q.categoryName || String(c.id) === q.categoryName);
      const candidates = exact.length ? exact : cats.filter(c => c.name.includes(q.categoryName!));
      const distinct = new Set(candidates.map(c => c.id));
      if (distinct.size > 1) throw new QianjiError({
        kind: "invalid", message: "分类匹配多项，请指定分类 ID。",
        details: { candidates: candidates.map(c => ({ categoryId: String(c.id), name: c.name, bookId: c.bookId })) },
      });
      const match = candidates[0];
      if (!match) {
        throw new QianjiError({
          kind: "not_found",
          message: `找不到分类「${q.categoryName}」`,
          hint: "先用 qianji_search_categories 看完整分类表，注意分类名要精确。",
        });
      }
      cateId = match.id;
      if (!q.bookId && String(cateId) !== q.categoryName) categoryBookIds = candidates.map(c => c.bookId);
    }

    const { rows, nextCursor } = this.mirror.listBills({ ...q, ...(categoryBookIds && { categoryBookIds }), ...(cateId === undefined ? {} : { cateId }) });
    return {
      bills: rows,
      ...(nextCursor ? { nextCursor: encodeCursor(nextCursor) } : {}),
      totalHint: `本次返回 ${rows.length} 条${nextCursor ? "，还有下一页" : "，已到末尾"}；本地镜像共 ${this.mirror.billSummary().count} 条有效账单。`,
    };
  }

  async stats(q: {
    dimension: StatDimension;
    basis?: "account" | "receipt";
    fromTime?: number;
    toTime?: number;
    bookId?: string;
    accountId?: string;
    currency?: string;
  }): Promise<StatResult & { dimension: StatDimension; range: { from?: number; to?: number } }> {
    await this.ensureSynced();
    const result = this.mirror.aggregate(q.dimension, {
      basis: q.basis,
      ...(q.bookId === undefined ? {} : { bookId: q.bookId }),
      ...(q.accountId === undefined ? {} : { assetId: q.accountId }),
      ...(q.currency === undefined ? {} : { currency: q.currency }),
      ...(q.fromTime === undefined ? {} : { fromTime: q.fromTime }),
      ...(q.toTime === undefined ? {} : { toTime: q.toTime }),
    });
    return {
      ...result,
      dimension: q.dimension,
      range: {
        ...(q.fromTime === undefined ? {} : { from: q.fromTime }),
        ...(q.toTime === undefined ? {} : { to: q.toTime }),
      },
    };
  }

  async estimateBase(totals: StatResult["totalsByCurrency"]) {
    const login = await this.ensureLogin();
    const base = supportedCurrency(login.baseCurrency ?? "");
    const requiresRates = Object.keys(totals).some(c => c !== base && (c === "CNY" || c === "JPY"));
    const quotes = requiresRates ? await this.port.currencyList().catch(() => []) : [];
    const prices: Record<string, number> = { CNY: 1 };
    const quoteTimes: Record<string, string> = {};
    for (const quote of quotes) {
      prices[quote.symbol] = quote.basePrice;
      if ((quote.symbol === "JPY" || quote.symbol === "CNY") && quote.priceTime > 0) quoteTimes[quote.symbol] = new Date(quote.priceTime * 1000).toISOString();
    }
    let expenseCents = 0, incomeCents = 0, unavailableCount = 0;
    for (const [currency, t] of Object.entries(totals)) {
      if (currency !== base && (!(currency === "JPY" || currency === "CNY") || !(prices[currency]! > 0 && prices[base]! > 0))) {
        unavailableCount += t.count - t.excludedCount;
        continue;
      }
      expenseCents += Math.round(convertAmount(t.expenseCents / 100, currency, base, { prices }) * 100);
      incomeCents += Math.round(convertAmount(t.incomeCents / 100, currency, base, { prices }) * 100);
    }
    return { currency: base, expense: String(expenseCents / 100), income: String(incomeCents / 100), quoteTimes, unavailableCount };
  }

  async listBooks(): Promise<Book[]> {
    await this.ensureCatalogs({});
    return this.mirror.listBooks();
  }

  async listCategories(bookId?: string): Promise<Category[]> {
    await this.ensureCatalogs({ categories: bookId ?? true });
    return this.mirror.listCategories(bookId);
  }

  async listAssets(bookId?: string): Promise<Asset[]> {
    await this.ensureCatalogs({ accounts: true });
    return this.mirror.listAssets(bookId);
  }

  dispose(): void {
    this.closed = true;
    if (this.active) {
      this.active.progress.phase = "failed";
      this.active.progress.error = "同步服务已关闭；重试原调用可重新同步。";
      this.saveProgress(this.active.progress);
      this.active.lock.close();
      this.active = undefined;
    }
    this.port.dispose();
    this.mirror.close();
  }
}

function clampPages(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return DEFAULT_MAX_PAGES;
  const v = Math.floor(n);
  if (v <= 0) return 1;
  return Math.min(v, PAGE_HARD_CAP);
}

export function encodeCursor(c: { time: number; id: string }): string {
  return Buffer.from(`${c.time}|${c.id}`, "utf8").toString("base64url");
}

export function decodeCursor(s: string): { time: number; id: string } {
  let raw: string;
  try {
    raw = Buffer.from(s, "base64url").toString("utf8");
  } catch {
    throw new QianjiError({ kind: "config", message: "cursor 不是合法的分页游标", hint: "把上次返回的 nextCursor 原样传回来。" });
  }
  const sep = raw.indexOf("|");
  const time = Number(raw.slice(0, sep));
  const id = raw.slice(sep + 1);
  if (sep <= 0 || !Number.isFinite(time) || id === "") {
    throw new QianjiError({ kind: "config", message: "cursor 解析失败", hint: "把上次返回的 nextCursor 原样传回来。" });
  }
  return { time, id };
}
