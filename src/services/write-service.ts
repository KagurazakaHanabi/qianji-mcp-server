/**
 * 写服务（M1）：单笔新增 / 编辑 / 删除 / 转账。
 *
 * 设计要点：
 *   - **幂等靠 request_id**：同一 requestId 重放不会重复记账；台账在本地 SQLite 的
 *     `write_log` 表里，先落 pending 再发请求，进程崩了也能看出「可能已经发出去过」。
 *   - **三态回执**：applied / already_applied / unknown。unknown 表示网络异常、
 *     不确定上游有没有落库 —— 只查不重发，避免重复记账。
 *   - **金额按币种最小单位取整**（JPY 0 位、CNY 2 位），不为 JPY 编造小数。
 *   - **跨币种由我们算 extra.curr**：官方客户端自己算，服务端不补（抓包证实）。
 *   - 写后回读：推完立刻增量拉一次，把结果落到镜像里并核对金额，回执里带上 verified。
 */
import { createHash, randomUUID } from "node:crypto";

import type { Config } from "../config.js";
import { convertAmount, roundToMinor, type CurrencyRates } from "../core/currency.js";
import { DEFAULT_REMARK_STYLE, formatRemark, type RemarkStyle } from "../core/remark-style.js";
import { QianjiError, toQianjiError } from "../core/errors.js";
import { BILL_STATUS, BILL_TYPE, BOOK_DEFAULT, isCreditAccount } from "../core/protocol.js";
import { printedCents, receiptTotalCents, supportedCurrency, type ReceiptSource, type StoredReceipt } from "../core/receipt.js";
import { formatOccurredAt } from "../core/localtime.js";
import type { Asset, BillSummary, Category, SyncResult, WriteKind, WriteReceipt, WriteStatus } from "../core/types.js";
import type { Mirror, WriteLogRow } from "../mirror.js";
import { isObject } from "../normalize.js";
import type { QianjiPort } from "../ports/qianji-port.js";
import type { CatalogNeed } from "./qianji-service.js";
import {
  DEFAULT_EXTRA,
  bigLiteral,
  buildBillObject,
  type BillDraft,
  type BillExtra,
  type ExtraCurr,
} from "../write/payload.js";

/** 写路径需要的目录能力（由 read 服务提供，避免两个服务互相 import 成环）。 */
export interface CatalogProvider {
  ensureSynced(): Promise<unknown>;
  ensureCatalogs(need: CatalogNeed): Promise<unknown>;
}

export interface AddBillInput {
  type: "expense" | "income";
  /** 账户原币金额（JPY 账户就填日元，CNY 账户就填人民币）。 */
  amount: number | string;
  /** 账户 id 或名称。 */
  account: string;
  /** 分类名。 */
  category: string;
  /** 备注原文。给了就原样使用，不再套备注风格。 */
  remark?: string;
  /** 商户名：未给 remark 时，按备注风格拼进备注（会走 aliases 别名替换）。 */
  merchant?: string;
  /** 商品明细：未给 remark 时，按备注风格拼进备注。 */
  items?: string[];
  /** Unix 秒；默认现在。 */
  time?: number;
  /** 账本 id，默认 "-1"。 */
  bookId?: string;
  requestId?: string;
}

export interface AddTransferInput {
  /** 转出账户原币金额。 */
  amount: number | string;
  fromAccount: string;
  toAccount: string;
  /** 实际到账金额，跨币种必填。 */
  targetAmount?: number | string;
  remark?: string;
  time?: number;
  bookId?: string;
  requestId?: string;
  type?: "transfer" | "credit_repayment";
}

export interface UpdateBillInput {
  billId: string;
  amount?: number | string;
  category?: string;
  account?: string;
  remark?: string;
  time?: number;
  requestId?: string;
}

export interface DeleteBillInput {
  billId: string;
  requestId?: string;
}

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

export class QianjiWriteService {
  private ratesCache?: { at: number; rates: CurrencyRates };

  constructor(
    private readonly cfg: Config,
    private readonly port: QianjiPort,
    private readonly mirror: Mirror,
    private readonly catalogs: CatalogProvider,
    /**
     * 备注风格：只有 merchant/items 拼装备注时才用到。
     * 传函数时每次记账都会重新取（带 mtime 缓存），这样改完配置文件不用重启进程。
     */
    private readonly remarkStyle: RemarkStyle | (() => RemarkStyle) = DEFAULT_REMARK_STYLE,
  ) {
    mirror.bindAccount(cfg.email);
  }

  // ------------------------------------------------------------ 对外

  async recordReceipt(source: ReceiptSource, chargedAmount: string | undefined, requestId: string, time: number) {
    const stored = this.mirror.receiptSource(requestId);
    source = { bookId: source.bookId ?? stored?.source.bookId ?? this.cfg.defaultBookId,
      accountId: source.accountId, categoryId: source.categoryId, receiptCurrency: source.receiptCurrency, totalText: source.totalText,
      occurredAt: source.occurredAt, merchant: source.merchant, items: source.items, itemization: source.itemization };
    const totalCents = receiptTotalCents(source);
    if (stored && JSON.stringify(source) !== JSON.stringify(stored.source)) {
      throw new QianjiError({ kind: "invalid", code: "request_id_conflict", message: "操作键已绑定其他票面内容。" });
    }

    let currency = stored?.accountCurrency;
    if (!currency) {
      await this.catalogs.ensureCatalogs({ accounts: true, categories: source.bookId });
      this.resolveBook(source.bookId);
      this.resolveCategory(source.categoryId, source.bookId!, 0);
      const asset = this.resolveAccount(source.accountId);
      currency = supportedCurrency(asset.currency.toUpperCase());
    }
    const receipt: StoredReceipt = stored ?? { source, totalCents, occurredAtSeconds: time, accountCurrency: currency, createdAt: Math.floor(Date.now() / 1000) };
    const crossCurrency = currency !== source.receiptCurrency;
    if (!crossCurrency && chargedAmount !== undefined) throw this.invalid("同币种小票只填 totalText，请移除 chargedAmount。");
    if (crossCurrency && chargedAmount === undefined) {
      this.mirror.reserveReceipt(requestId, receipt);
      const existing = this.mirror.getWriteLog(requestId);
      if (existing) return this.replayReceipt(existing);
      return { status: "awaiting_settlement" as const, requestId, ...receipt };
    }
    const amount = chargedAmount === undefined ? totalCents / 100 : printedCents(chargedAmount, currency) / 100;
    return this.createBill({ type: "expense", amount, account: source.accountId, category: source.categoryId, bookId: source.bookId,
      merchant: source.merchant, items: source.items.map(item => item.name), time: receipt.occurredAtSeconds, requestId }, receipt);
  }

  async addBill(input: AddBillInput): Promise<WriteReceipt> {
    return this.createBill(input);
  }

  private async createBill(input: AddBillInput, receipt?: StoredReceipt): Promise<WriteReceipt> {
    const kind = receipt ? "record_receipt" : "add_bill";
    const requestId = this.requestId(input.requestId);
    const inputHash = requestFingerprint(receipt ? { ...input, source: receipt.source } : input);
    const replay = this.replay(requestId, kind, inputHash);
    if (replay) return replay;

    if (input.remark !== undefined && (input.merchant !== undefined || input.items !== undefined)) {
      throw this.invalid("remark 与 merchant/items 请选择一种备注方式，未写入。");
    }
    await this.catalogs.ensureCatalogs({ accounts: true, categories: input.bookId ?? this.cfg.defaultBookId });
    const base = await this.baseCurrency();
    const book = this.resolveBook(input.bookId);
    const asset = this.resolveAccount(input.account);
    const type = input.type === "income" ? BILL_TYPE.INCOME : BILL_TYPE.EXPENSE;
    const category = this.resolveCategory(input.category, book.id, type === BILL_TYPE.EXPENSE ? 0 : 1);
    const currency = this.currencyOf(asset);
    const money = this.requireMoney(input.amount, currency);

    if (receipt && currency !== receipt.accountCurrency) throw this.invalid("付款账户币种已变化，请重新核对结算币种。");

    const now = Math.floor(Date.now() / 1000);
    const billId = this.mirror.allocateBillId();
    const extra = await this.extraForSingle(currency, base, money);
    const draft: BillDraft = {
      id: billId,
      userId: await this.userId(),
      bookId: book.id,
      type,
      money,
      cateId: category.id,
      assetId: asset.id,
      fromId: -1,
      targetId: -1,
      time: this.normalizeTime(input.time, now),
      createTime: now,
      updateTime: now,
      remark: this.resolveRemark(input) ?? "",
      fromAct: asset.name,
      targetAct: null,
      extra,
    };
    return this.push({
      requestId,
      kind, inputHash, receipt,
      summary: { amount: money, currency, account: asset.name, accountId: String(asset.id), category: category.name,
        categoryId: String(category.id), occurredAt: formatOccurredAt(draft.time), remark: draft.remark },
      billId,
      bill: buildBillObject(draft),
    });
  }

  /** 备注：显式 remark 优先；否则用 merchant/items 按备注风格拼。 */
  private resolveRemark(input: AddBillInput): string | undefined {
    const explicit = input.remark?.trim();
    if (explicit) return explicit;
    const style = typeof this.remarkStyle === "function" ? this.remarkStyle() : this.remarkStyle;
    return formatRemark(style, { merchant: input.merchant, items: input.items });
  }

  async addTransfer(input: AddTransferInput): Promise<WriteReceipt> {
    const requestId = this.requestId(input.requestId);
    const kind: WriteKind = "add_transfer";
    const { type = "transfer", ...fields } = input;
    const repayment = type === "credit_repayment";
    const inputHash = requestFingerprint({ ...fields, type });
    const replay = this.replay(requestId, "add_transfer", inputHash);
    if (replay) return replay;

    await this.catalogs.ensureCatalogs({ accounts: true });
    const book = this.resolveBook(input.bookId);
    const from = this.resolveAccount(input.fromAccount);
    const to = this.resolveAccount(input.toAccount);
    if (repayment && isCreditAccount(to.type) !== true) {
      throw this.invalid("信用还款的转入账户必须已确认为信用账户，请用 qianji_search_accounts 核对 isCreditAccount。");
    }
    if (from.id === to.id) {
      throw this.invalid("转出和转入是同一个账户", "换一个目标账户。");
    }
    const fromCur = this.currencyOf(from);
    const toCur = this.currencyOf(to);
    const money = this.requireMoney(input.amount, fromCur);
    if (fromCur !== toCur && input.targetAmount === undefined) throw this.invalid("跨币种转账需提供实际到账金额 toAmount。");
    const target = this.requireMoney(input.targetAmount ?? money, toCur);

    if (fromCur === toCur && target !== money) throw this.invalid("同币种转账的转入金额必须等于转出金额，未写入。");

    const now = Math.floor(Date.now() / 1000);
    const billId = this.mirror.allocateBillId();
    const extra: BillExtra = { ...DEFAULT_EXTRA };
    if (fromCur !== toCur) {
      // 与官方客户端一致：bs/bv 用转出币种本身（不是本位币），ts/tv 是转入币种金额。
      extra.curr = { ss: fromCur, sv: money, bs: fromCur, bv: money, ts: toCur, tv: target };
    }
    const draft: BillDraft = {
      id: billId,
      userId: await this.userId(),
      bookId: book.id,
      type: repayment ? BILL_TYPE.CREDIT_REPAYMENT : BILL_TYPE.TRANSFER,
      money,
      cateId: -1,
      assetId: -1,
      fromId: from.id,
      targetId: to.id,
      time: this.normalizeTime(input.time, now),
      createTime: now,
      updateTime: now,
      remark: input.remark ?? "",
      fromAct: from.name,
      targetAct: to.name,
      extra,
    };
    return this.push({
      requestId,
      kind, inputHash,
      summary: { type, fromAccountId: String(from.id), fromAccount: from.name, toAccountId: String(to.id),
        amount: money, currency: fromCur, accountId: String(from.id), account: from.name,
        toAccount: to.name, toAmount: target, toCurrency: toCur, occurredAt: formatOccurredAt(draft.time), remark: draft.remark },
      billId,
      bill: buildBillObject(draft),
    });
  }

  async updateBill(input: UpdateBillInput): Promise<WriteReceipt> {
    const requestId = this.requestId(input.requestId);
    const inputHash = requestFingerprint(input);
    const replay = this.replay(requestId, "update_bill", inputHash);
    if (replay) return replay;

    const fields = (["amount", "category", "account", "remark", "time"] as const).filter(key => input[key] !== undefined);
    if (!fields.length) throw this.invalid("请至少提供一个修改字段，未修改账单。");
    await this.catalogs.ensureSynced();
    const raw = this.mirror.getBillRaw(input.billId);
    const existing = this.mirror.getBill(input.billId);
    if (!raw || !existing) {
      throw this.notFound(
        `镜像里没有账单 ${input.billId}`,
        "先跑 qianji_sync（或 qianji_list_bills 触发自动同步）再改。",
      );
    }
    const type = Number(raw["type"] ?? existing.type);
    if (type !== BILL_TYPE.EXPENSE && type !== BILL_TYPE.INCOME) {
      throw this.invalid(
        `M1 只支持修改支出/收入账单，这条是 type=${type}`,
        "转账/退款/报销的修改留到 M2。",
      );
    }

    if (existing.status !== 1) throw this.notFound("账单已删除");
    if (input.account !== undefined || input.category !== undefined || input.amount !== undefined) {
      await this.catalogs.ensureCatalogs({
        accounts: input.account !== undefined || input.amount !== undefined,
        categories: input.category === undefined ? undefined : existing.bookId
      });
    }
    const now = Math.floor(Date.now() / 1000);
    const bill: Record<string, unknown> = {
      ...raw,
      id: bigLiteral(input.billId),
      bookid: existing.bookId === BOOK_DEFAULT ? -1 : bigLiteral(existing.bookId),
      status: BILL_STATUS.NOT_SYNCED,
      updatetime: now,
    };
    if (input.time !== undefined) bill.time = this.normalizeTime(input.time, existing.time);
    if (input.remark !== undefined) bill.remark = input.remark;
    const category = input.category === undefined ? undefined : this.resolveCategory(input.category, existing.bookId, type === BILL_TYPE.EXPENSE ? 0 : 1);
    if (category) {
      bill.cateid = category.id;
      if (bill.cateid !== existing.cateId) bill.category = null;
    }

    const account = input.account === undefined ? undefined : this.resolveAccount(input.account);
    const changedAccount = account !== undefined && account.id !== existing.assetId;
    if (changedAccount) {
      bill.assetid = account.id;
      bill.fromact = account.name;
    }
    let summaryCurrency = existing.currency;
    if (changedAccount || input.amount !== undefined) {
      const base = await this.baseCurrency();
      const asset = account ?? this.resolveAccount(String(existing.assetId));
      const currency = this.currencyOf(asset);
      if (changedAccount && input.amount === undefined && currency !== existing.currency) throw this.invalid("变更到账户币种不同时，请提供新账户原币金额 amount。");
      summaryCurrency = currency;
      const money = this.requireMoney(input.amount ?? Number(raw.money), currency);
      if (changedAccount || money !== raw.money) {
        bill.money = money;
        const extra = { ...(isObject(raw.extra) ? raw.extra : {}) };
        const { curr } = await this.extraForSingle(currency, base, money);
        if (curr) extra.curr = curr;
        else delete extra.curr;
        bill.extra = extra;
      }
    }
    return this.push({
      requestId,
      kind: "update_bill", inputHash, changedFields: fields.map(key => ({time: "occurredAt", account: "accountId", category: "categoryId", remark: "remark", amount: "amount"})[key]),
      summary: { amount: Number(bill.money), currency: summaryCurrency, account: account?.name ?? existing.assetName,
        accountId: String(bill.assetid), category: category?.name ?? existing.cateName, categoryId: String(bill.cateid),
        occurredAt: formatOccurredAt(Number(bill.time)), remark: String(bill.remark ?? "") },
      billId: input.billId,
      bill,
    });
  }

  async deleteBill(input: DeleteBillInput): Promise<WriteReceipt> {
    const billId = String(input.billId);
    if (!/^\d{6,}$/.test(billId)) {
      throw this.invalid(`账单 id 不合法：${billId}`, "账单 id 是 19 位数字字符串。");
    }
    const requestId = this.requestId(input.requestId);
    const inputHash = requestFingerprint(input);
    const replay = this.replay(requestId, "delete_bill", inputHash);
    if (replay) return replay;

    await this.catalogs.ensureSynced();
    const row = this.mirror.getBill(billId);
    if (!row || row.status !== BILL_STATUS.NORMAL) throw this.notFound("本地镜像中没有这笔有效账单，请先同步核对 billId。");
    const isTransfer = row.type === BILL_TYPE.TRANSFER || row.type === BILL_TYPE.CREDIT_REPAYMENT;
    const parsedToAmount = row.toAmount === undefined ? undefined : Number(row.toAmount);
    const summary: BillSummary = isTransfer
      ? {
          type: row.type === BILL_TYPE.CREDIT_REPAYMENT ? "credit_repayment" : "transfer",
          amount: row.moneyCents / 100,
          currency: row.currency,
          ...(row.fromAccountId ? { fromAccountId: row.fromAccountId, accountId: row.fromAccountId } : {}),
          ...(row.fromAccount ? { fromAccount: row.fromAccount, account: row.fromAccount } : {}),
          ...(row.toAccountId ? { toAccountId: row.toAccountId } : {}),
          ...(row.toAccount ? { toAccount: row.toAccount } : {}),
          ...(parsedToAmount !== undefined && Number.isFinite(parsedToAmount) ? { toAmount: parsedToAmount } : {}),
          ...(row.toCurrency ? { toCurrency: row.toCurrency } : {}),
          occurredAt: formatOccurredAt(row.time),
          remark: row.remark,
        }
      : {
          amount: row.moneyCents / 100,
          currency: row.currency,
          account: row.assetName,
          category: row.cateName,
          occurredAt: formatOccurredAt(row.time),
          remark: row.remark,
        };
    return this.push({
      requestId,
      kind: "delete_bill", inputHash,
      summary,
      billId,
      del: true,
    });
  }

  /** 查回执：unknown/pending 时会尝试用一次增量拉取来「只查不重发」地对账。 */
  async getReceipt(requestId: string): Promise<WriteReceipt> {
    const log = this.mirror.getWriteLog(requestId);
    if (!log) {
      throw this.notFound(`没有 requestId=${requestId} 的写操作记录`, "回执只在本地台账里，进程重装/换库就查不到。");
    }
    if (log.status === "pending" || log.status === "unknown") {
      const reconciled = await this.reconcile(log);
      if (reconciled) return reconciled;
    }
    return this.receiptFromLog(log);
  }

  listReceipts(limit: number): WriteReceipt[] {
    return this.mirror.listWriteLogs(Math.min(Math.max(limit, 1), 100)).map((row) => this.receiptFromLog(row));
  }

  // ------------------------------------------------------------ 推送与台账

  private async push(params: {
    requestId: string;
    kind: WriteKind;
    billId: string;
    inputHash: string;
    summary?: BillSummary;
    changedFields?: string[];
    receipt?: StoredReceipt;
  } & ({ bill: Record<string, unknown>; del?: false } | { del: true })): Promise<WriteReceipt> {
    const { requestId, kind, billId } = params;
    const payloadHash = params.del ? "" : billFingerprint(params.bill);
    const { claimed, log } = this.mirror.claimWrite(requestId, kind, billId, payloadHash, params.inputHash, params.summary, params.changedFields, params.receipt);
    if (!claimed) return this.replayReceipt(log);

    let ack: SyncResult;
    try {
      ack = params.del
        ? await this.port.billSync({ delIds: [billId] })
        : await this.port.billSync({ bills: [params.bill] });
    } catch (e) {
      const err = toQianjiError(e);
      if (["timeout", "upstream", "contract"].includes(err.kind)) {
        const saved = this.mirror.finishWrite(log, "unknown");
        if (saved.status !== "unknown") return this.receiptFromLog(saved);
        return {
          ...this.receiptFromLog(saved),
          message: `无法确认上游写入结果（${err.message}）。不要换 requestId 重发，请用 qianji_get_write 对账。`,
        };
      }
      const saved = this.mirror.finishWrite(log, "failed");
      return { ...this.receiptFromLog(saved), message: err.message };
    }

    const accepted = params.del
      ? ack.delIds.includes(billId)
      : ack.newIds.includes(billId) || ack.updateIds.includes(billId);
    let status: WriteStatus = "unknown";
    if (accepted && !ack.hasFailed) status = "applied";
    if (!accepted && ack.hasFailed) status = "failed";
    const saved = this.mirror.finishWrite(log, status, JSON.stringify(ack));
    const receipt = this.receiptFromLog(saved);
    if (status === "applied") {
      receipt.verified = await this.verify(log);
    } else if (status === "unknown") {
      receipt.message = "回包未明确确认目标账单，请用 qianji_get_write 对账。";
    }
    return receipt;
  }

  /** 只接受本次回读中出现的目标记录。回读不负责推进整库水位。 */
  private async verify(log: WriteLogRow): Promise<{ found: boolean; mismatches: string[] }> {
    const since = Math.max(0, log.createdAt - 300);
    const lastTimes: Record<string, number> = { [BOOK_DEFAULT]: since };
    for (const book of this.mirror.listBooks()) lastTimes[book.id] = since;
    let pageOffset = 0;
    let pageSign = "";
    let sawDifferent = false;
    try {
      for (let i = 0; i < 10; i += 1) {
        const page = await this.port.syncPull({ bookId: BOOK_DEFAULT, lastTimes, pageOffset, pageSign });
        const bill = page.bills.find((item) => item.id === log.billId);
        const deleted = page.deletedBillIds.includes(log.billId) || bill?.status === 0;
        if (deleted && log.kind === "delete_bill") {
          this.mirror.markDeleted([log.billId]);
          return { found: true, mismatches: [] };
        }
        if (!deleted && bill?.status === 1 && log.kind !== "delete_bill") {
          if (bill.raw && billFingerprint(bill.raw) === log.payloadHash) {
            this.mirror.upsertBills([bill]);
            return { found: true, mismatches: [] };
          }
          sawDifferent = true;
        }
        if (!page.hasMore) break;
        pageOffset = page.nextOffset;
        pageSign = page.nextPageSign;
      }
    } catch {
      return { found: false, mismatches: ["增量回读失败"] };
    }
    return { found: sawDifferent, mismatches: [sawDifferent ? "上游账单字段与提交的修改不一致" : "增量回读尚未出现目标变更"] };
  }

  private async reconcile(log: WriteLogRow): Promise<WriteReceipt | undefined> {
    const result = await this.verify(log);
    if (!result.found || result.mismatches.length) return undefined;
    const updated = this.mirror.finishWrite(log, "applied", log.ack);
    return {
      ...this.receiptFromLog(updated),
      message: "通过增量拉取对账确认已落库（未重发请求）。",
    };
  }

  private replay(requestId: string, kind: WriteKind, inputHash: string): WriteReceipt | undefined {
    const log = this.mirror.getWriteLog(requestId);
    if (!log) return undefined;
    this.mirror.checkWriteIntent(log, kind, inputHash);
    if (log.status === "failed") return undefined; // 明确失败后，可按原参数重试
    return this.replayReceipt(log);
  }

  private replayReceipt(log: WriteLogRow): WriteReceipt {
    const receipt = this.receiptFromLog(log);
    if (log.status === "applied") {
      return { ...receipt, status: "already_applied", message: "同一个 requestId 之前已成功，本次没有重复发送。" };
    }
    if (log.status === "pending" || log.status === "unknown") {
      return {
        ...receipt,
        status: "unknown",
        message: "这个 requestId 上次结果未知（可能已落库）。不要换 requestId 重发，先调 qianji_get_write 对账。",
      };
    }
    return receipt;
  }

  private receiptFromLog(log: WriteLogRow): WriteReceipt {
    const ack = log.ack ? (JSON.parse(log.ack) as SyncResult) : undefined;
    return {
      requestId: log.requestId,
      kind: log.kind as WriteKind,
      status: log.status === "pending" ? "unknown" : log.status as WriteStatus,
      billId: log.billId,
      createdAt: log.createdAt,
      ...(log.bill && { bill: log.bill }),
      ...(log.changedFields && { changedFields: log.changedFields }),
      ...(ack ? { serverAck: ack } : {}),
    };
  }

  // ------------------------------------------------------------ 目录解析

  private resolveBook(bookId?: string): { id: string } {
    const id = bookId ?? this.cfg.defaultBookId;
    if (id === BOOK_DEFAULT) return { id };
    const books = this.mirror.listBooks();
    const byId = books.find(b => b.id === id);
    if (byId) return { id: byId.id };
    if (/^\d+$/.test(id)) throw this.notFound("账本 ID 不存在：" + id);
    const matches = books.filter(b => b.name === id);
    if (matches.length > 1) throw this.invalid("存在同名账本，请使用账本 ID。", matches.map(b => b.id).join(", "));
    const found = matches[0];
    if (!found) {
      throw this.notFound(
        `找不到账本：${id}`,
        `用 qianji_list_books 看可用账本（默认账本是 "${BOOK_DEFAULT}"）。`,
      );
    }
    return { id: found.id };
  }

  private resolveAccount(ref: string): Asset & { currency: string } {
    const assets = this.mirror.listAssets();
    const byId = assets.find((a) => String(a.id) === String(ref));
    if (byId) return { ...byId, currency: String(byId.raw?.["currency"] ?? "") };
    if (/^\d+$/.test(ref)) throw this.notFound("账户 ID 不存在：" + ref);
    const matches = assets.filter((a) => a.name === ref);
    if (matches.length === 1) {
      const a = matches[0]!;
      return { ...a, currency: String(a.raw?.["currency"] ?? "") };
    }
    if (matches.length > 1) {
      throw this.invalid(
        `账户名「${ref}」有 ${matches.length} 个同名账户`,
        `用 id 指定：${matches.map((a) => `${a.id}`).join(", ")}`,
      );
    }
    const fuzzy = assets.filter((a) => a.name.includes(ref)).slice(0, 8);
    throw this.notFound(
      `找不到账户：${ref}`,
      fuzzy.length > 0
        ? `相近的有：${fuzzy.map((a) => `${a.name}(${a.id})`).join("、")}`
        : "用 qianji_search_accounts 看账户列表；镜像可能是旧的，先 qianji_sync。",
    );
  }

  private resolveCategory(name: string, bookId: string, categoryType: 0 | 1): Category {
    const sameType = this.mirror.listCategories(bookId).filter(c => c.type === categoryType);
    const byId = sameType.find(c => String(c.id) === name);
    if (byId) return byId;
    if (/^\d+$/.test(name)) throw this.notFound("该账本和类型下没有分类 ID：" + name);
    const pool = sameType.filter(c => c.name === name);
    if (pool.length === 1) return pool[0]!;
    if (pool.length > 1) {
      throw this.invalid(
        `分类名「${name}」在该账本中不唯一`,
        `请使用分类 ID（候选：${pool.map((c) => `${c.id}`).join(", ")}）。`,
      );
    }
    const fuzzy = sameType.filter((c) => c.name.includes(name)).slice(0, 8);
    throw this.notFound(
      `找不到${categoryType === 0 ? "支出" : "收入"}分类：${name}`,
      fuzzy.length > 0
        ? `相近的有：${fuzzy.map((c) => c.name).join("、")}`
        : "分类是二级结构，请用具体分类名（例如「午餐」而不是「三餐」），或用 qianji_search_categories 查。",
    );
  }

  // ------------------------------------------------------------ 金额 / 币种

  private async baseCurrency(): Promise<string> {
    const login = await this.port.login();
    const base = (login.baseCurrency || "").toUpperCase();
    if (!base) {
      throw this.invalid(
        "登录响应里没有本位币（userconfigs.basecur）",
        "无法折算跨币种金额；请在钱迹里设置本位币后重试。",
      );
    }
    return supportedCurrency(base);
  }

  private async rates(): Promise<CurrencyRates> {
    if (this.ratesCache && Date.now() - this.ratesCache.at < 30 * 60_000) return this.ratesCache.rates;
    const list = await this.port.currencyList();
    const prices: Record<string, number> = {};
    let priceTime = 0;
    for (const item of list) {
      prices[item.symbol] = item.basePrice;
      priceTime = Math.max(priceTime, item.priceTime);
    }
    const rates: CurrencyRates = { prices, priceTime };
    this.ratesCache = { at: Date.now(), rates };
    return rates;
  }

  private currencyOf(asset: Asset): string {
    const raw = String(asset.raw?.["currency"] ?? "").toUpperCase();
    return supportedCurrency(raw);
  }

  /** 金额校验 + 按币种最小单位取整。 */
  private requireMoney(amount: number | string, currency: string): number {
    const code = supportedCurrency(currency);
    if (typeof amount === "string") return printedCents(amount, code) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw this.invalid(`金额必须是正数，收到：${String(amount)}`, "金额是账户原币（例如 3 表示 3.00 CNY / 3 JPY）。");
    }
    if (amount > 1e12) {
      throw this.invalid(`金额过大：${amount}`, "确认一下是不是把「分」当成「元」传了。");
    }
    if (roundToMinor(amount, currency) !== amount) throw this.invalid(`金额 ${amount} 超出 ${currency} 的有效精度。`);
    return amount;
  }

  private async extraForSingle(currency: string, base: string, money: number): Promise<BillExtra> {
    const extra: BillExtra = { ...DEFAULT_EXTRA };
    if (currency !== base) {
      const bv = convertAmount(money, currency, base, await this.rates());
      const curr: ExtraCurr = { ss: currency, sv: money, bs: base, bv, ts: base, tv: bv };
      extra.curr = curr;
    }
    return extra;
  }

  // ------------------------------------------------------------ 杂项

  private async userId(): Promise<string> {
    const login = await this.port.login();
    if (!login.userId) {
      throw new QianjiError({ kind: "auth", message: "登录响应里没有 userId，无法写账单", hint: "重新检查 QIANJI_EMAIL / QIANJI_PWD_HASH。" });
    }
    return login.userId;
  }

  private normalizeTime(time: number | undefined, fallback: number): number {
    if (time === undefined) return fallback;
    if (!Number.isInteger(time) || time < 946_684_800 || time > 253_402_300_799) {
      throw this.invalid(`time 需要是 Unix 秒（整数），收到：${String(time)}`, "优先照抄票面本地时间，或提供带偏移的 ISO 时间。");
    }
    return time;
  }

  private requestId(input?: string): string {
    if (input === undefined) return `mcp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    if (!REQUEST_ID_RE.test(input)) {
      throw this.invalid(`requestId 不合法：${input}`, "只允许字母数字和 . _ : -，最长 120 字符。");
    }
    return input;
  }

  private invalid(message: string, hint?: string): QianjiError {
    return new QianjiError({ kind: "invalid", message, ...(hint ? { hint } : {}) });
  }

  private notFound(message: string, hint?: string): QianjiError {
    return new QianjiError({ kind: "not_found", message, ...(hint ? { hint } : {}) });
  }
}

// 只比较用户可修改的状态和汇率快照，服务端自行维护的时间戳不参与。
function billFingerprint(bill: Record<string, unknown>): string {
  const curr = isObject(bill.extra) && isObject(bill.extra.curr) ? bill.extra.curr : {};
  const values = [
    bill.type, bill.money, bill.cateid ?? -1, bill.assetid ?? -1, bill.remark ?? "", bill.time,
    bill.fromid ?? -1, bill.targetid ?? -1,
    curr.ss, curr.sv, curr.bs, curr.bv, curr.ts, curr.tv,
  ];
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function requestFingerprint(input: object): string {
  const entries = Object.entries(input).filter(([key, value]) => key !== "requestId" && value !== undefined);
  entries.sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
