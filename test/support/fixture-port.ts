/**
 * 离线夹具适配器：用录制好的上游响应跑通「port → normalize → service → mirror」全链路。
 *
 * 存在意义：CI 里不该出现真实账号，也不该依赖上游在线；协议一变，只要重录夹具就能复现。
 *
 * 写路径：`billSync` 不落任何外部状态，只把「服务端确认了哪些 id」按请求内容构造出来，
 * 并把写进去的账单放进 `serverBills` 覆盖层，让 `syncPull` 的增量回读能看见它们
 * —— 这样 `verify()` / `reconcile()` 才会走真实分支。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { QianjiPort } from "../../src/ports/qianji-port.js";
import type {
  Asset,
  Book,
  Category,
  CurrencyRate,
  LoginResult,
  ProbeResult,
  SyncPullInput,
  SyncPullPage,
  SyncResult,
} from "../../src/core/types.js";
import { stringifyWithBigInts } from "../../src/write/payload.js";
import {
  expectData,
  isObject,
  normalizeAssets,
  normalizeBill,
  normalizeBooks,
  normalizeCategories,
  normalizeSyncPage,
  parseUpstreamJson,
} from "../../src/normalize.js";

export interface BillSyncCall {
  /** 已经「按上线样子」还原的账单对象（id 是大整数字符串）。 */
  bills?: Array<Record<string, unknown>>;
  delIds?: string[];
}

/** 夹具汇率表：与真实抓包一致（baseprice 是兑 CNY 的汇率，字符串 6 位小数）。 */
export const FIXTURE_CURRENCY_RATES: CurrencyRate[] = [
  { symbol: "CNY", name: "人民币", basePrice: 1, priceTime: 1_793_750_401 },
  { symbol: "JPY", name: "日元", basePrice: 0.042165, priceTime: 1_793_750_401 },
  { symbol: "USD", name: "美元", basePrice: 6.684492, priceTime: 1_793_750_401 },
];

export class FixturePort implements QianjiPort {
  readonly kind = "fixture" as const;
  readonly syncCalls: SyncPullInput[] = [];
  readonly billSyncCalls: BillSyncCall[] = [];
  /** 客户端原始报文（id 还是 `@@big:…@@` 占位符），用于验证序列化细节。 */
  readonly rawBillSyncCalls: BillSyncCall[] = [];
  /** 写进去的账单（id → 原始报文形状），供 syncPull 覆盖层使用。 */
  readonly serverBills = new Map<string, Record<string, unknown>>();
  /** 服务端已删除的账单 id。 */
  readonly serverDeleted = new Set<string>();
  /** 设成非空时 billSync 直接抛这个错误（测 unknown 分支）。 */
  billSyncError?: Error;
  private authed = false;
  private books: Book[] = [];

  constructor(private readonly dir: string) {}

  async login(): Promise<LoginResult> {
    const data = expectData(this.load("login.json"), "account/login");
    this.authed = true;
    this.books = normalizeBooks({ data: { list: data["books"] } });
    return {
      userId: String((data["user"] as Record<string, unknown>)["id"]),
      userName: String((data["user"] as Record<string, unknown>)["name"] ?? ""),
      email: "fixture@example.com",
      utoken: String(data["token"]),
      devid: "fixture-devid",
      devname: "fixture",
      books: this.books,
      vipType: 1,
      vipEnd: 0,
      baseCurrency: "JPY",
      multiCurrency: true,
    };
  }

  isAuthenticated(): boolean {
    return this.authed;
  }

  async bookList(): Promise<Book[]> {
    return normalizeBooks(this.load("book_list.json"));
  }

  async categoryList(bookId: string): Promise<Category[]> {
    return normalizeCategories(this.load("category_list.json"), bookId);
  }

  async assetList(bookId: string): Promise<Asset[]> {
    return normalizeAssets(this.load("asset_list.json"), bookId);
  }

  async syncPull(input: SyncPullInput): Promise<SyncPullPage> {
    this.syncCalls.push(input);
    const file = input.pageSign === "" ? "sync_page1.json" : "sync_page2.json";
    const page = normalizeSyncPage(this.load(file), input.bookId);
    // 覆盖层：把写进「服务端」的账单/删除也反映出来，模拟真实增量拉取。
    const seen = new Set(page.bills.map((b) => b.id));
    const overlay = [...this.serverBills.values()]
      .map((raw) => normalizeBill(raw, input.bookId))
      .filter((b) => !seen.has(b.id));
    const deleted = [...this.serverDeleted];
    return {
      ...page,
      bills: [...page.bills, ...overlay],
      deletedBillIds: [...new Set([...page.deletedBillIds, ...deleted])],
    };
  }

  async billSync(params: BillSyncCall): Promise<SyncResult> {
    this.rawBillSyncCalls.push(params);
    if (this.billSyncError) throw this.billSyncError;
    const newIds: string[] = [];
    const updateIds: string[] = [];
    const delIds: string[] = [];
    if (params.delIds) {
      for (const id of params.delIds) {
        delIds.push(id);
        this.serverBills.delete(id);
        this.serverDeleted.add(id);
      }
    }
    // 把报文按「真实上线的样子」还原：占位符去掉引号 → 再按大整数守卫解析回来。
    const wireText = `[${(params.bills ?? []).map((b) => stringifyWithBigInts(b)).join(",")}]`;
    const materialized = parseUpstreamJson(wireText) as Array<Record<string, unknown>>;
    this.billSyncCalls.push({ bills: materialized, ...(params.delIds ? { delIds: params.delIds } : {}) });
    for (const bill of materialized) {
      const id = String(bill["id"] ?? "");
      const existed = this.serverBills.has(id);
      // 模拟服务端行为：新增/更新的账单回 status=1（已同步）。
      this.serverBills.set(id, { ...bill, status: 1 });
      if (existed) updateIds.push(id);
      else newIds.push(id);
    }
    const changeTotal = newIds.length + updateIds.length;
    return {
      newIds,
      updateIds,
      delIds,
      changeTotal,
      hasFailed: false,
      raw: { newIds, updateIds, delIds, changeTotal },
    };
  }

  async currencyList(): Promise<CurrencyRate[]> {
    return FIXTURE_CURRENCY_RATES;
  }

  async probe(): Promise<ProbeResult> {
    return {
      ok: true,
      baseUrl: "fixture://local",
      protocolImplVersion: "test",
      signAlgoVersion: "test",
      notes: ["fixture"],
    };
  }

  dispose(): void {
    this.authed = false;
  }

  private load(name: string): unknown {
    const text = readFileSync(join(this.dir, name), "utf8");
    // 走真实解析路径，这样「19 位整数不能丢精度」的守卫也被覆盖。
    return parseUpstreamJson(text);
  }
}

export function fixtureDir(): string {
  return join(process.cwd(), "test", "fixtures");
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return isObject(v);
}
