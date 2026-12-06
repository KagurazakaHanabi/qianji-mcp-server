import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { calendarDateFormatter, formatLocal, formatOccurredAt, parseLocalTime, timeZoneName } from "../core/localtime.js";
import { BILL_TYPE, isCreditAccount } from "../core/protocol.js";
import type { Category, WriteReceipt } from "../core/types.js";
import { QianjiError, toQianjiError } from "../core/errors.js";
import type { StoredReceipt } from "../core/receipt.js";
import type { Mirror } from "../mirror.js";
import { decodeCursor, PAGE_HARD_CAP, type QianjiService } from "../services/qianji-service.js";
import type { QianjiWriteService } from "../services/write-service.js";

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true };
const EDIT = { ...WRITE, destructiveHint: true };

function object<S extends z.ZodRawShape>(shape: S) {
  return z.object(shape, {
    errorMap: (issue, ctx) => {
      if (issue.code !== "unrecognized_keys") return { message: ctx.defaultError };
      const hints: Record<string, string> = {
        date: "occurredAt",
        time: "occurredAt",
        note: "remark（小票使用 merchant/items）",
        assetName: "accountId",
        assetId: "accountId",
        cateName: "categoryId",
        account: "accountId",
        category: "categoryId",
        amount: "小票只填 totalText"
      };
      return { message: "未知字段 " + issue.keys.map(k => k + (hints[k] ? " → " + hints[k] : "")).join("、") };
    }
  }).strict();
}

function result(payload: Record<string, unknown>, firstLine?: string) {
  const lines = firstLine ? [firstLine, JSON.stringify(payload)] : [JSON.stringify(payload)];
  return { structuredContent: payload, content: lines.map(text => ({ type: "text" as const, text })) };
}
async function run(fn: () => ReturnType<typeof result> | Promise<ReturnType<typeof result>>) {
  try { return await fn(); }
  catch (e) {
    const error = toQianjiError(e);
    if (error.code === "syncing") {
      const payload = { ...error.details, message: error.message, hint: error.hint };
      return { isError: true, _meta: { "qianji/sync": payload },
        content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
    }
    return {
      isError: true,
      content: [{ type: "text" as const, text: error.message }, { type: "text" as const, text: JSON.stringify(error.toJSON()) }]
    };
  }
}

export interface ResolvedRange {
  fromTime?: number;
  toTime?: number;
  text: string;
}

export function resolveRange(input: { month?: string; from?: string; to?: string }): ResolvedRange {
  if (input.month !== undefined) {
    if (input.from !== undefined || input.to !== undefined) throw new QianjiError({ kind: "invalid", message: "month 与 from/to 互斥。" });
    const m = /^(\d{4})-(\d{1,2})$/.exec(input.month.trim());
    if (!m) throw invalid(`month 需要 YYYY-MM 形式，收到: ${input.month}`);
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (month < 1 || month > 12) throw invalid("month 的月份必须在 1 至 12 之间");
    const first = `${m[1]}-${String(month).padStart(2, "0")}-01`;
    const next = `${month === 12 ? year + 1 : year}-${String(month % 12 + 1).padStart(2, "0")}-01`;
    return {
      fromTime: parseBound(first, false),
      toTime: parseBound(next, false) - 1,
      text: `${input.month}`,
    };
  }

  const fromTime = input.from ? parseBound(input.from, false) : undefined;
  const toTime = input.to ? parseBound(input.to, true) : undefined;
  if (fromTime !== undefined && toTime !== undefined && fromTime > toTime) throw new QianjiError({ kind: "invalid", message: "from 必须早于或等于 to。" });
  const text =
    fromTime === undefined && toTime === undefined
      ? "全部时间"
      : `${fromTime === undefined ? "最早" : formatLocal(fromTime)} ~ ${toTime === undefined ? "现在" : formatLocal(toTime)}`;
  return {
    ...(fromTime === undefined ? {} : { fromTime }),
    ...(toTime === undefined ? {} : { toTime }),
    text,
  };
}

function parseBound(raw: string, isEnd: boolean): number {
  const sec = parseLocalTime(raw, { endOfDay: isEnd });
  if (sec === undefined) {
    throw invalid(`无法解析时间: ${raw}（支持 YYYY-MM-DD、YYYY-MM-DD HH:mm、带偏移的 ISO 时间、Unix 秒）`);
  }
  return sec;
}

// ---------------------------------------------------------------- 写入时间解析
//
// 模型经常把小票上的「14:21」心算成 epoch；算错一次后还会拿错值当锚点继续加减（真实事故：+2:47）。
// 所以写工具的时间允许直接传本地时间字符串，由这里统一换算，模型只需要照抄票面。

export function parseClock(raw: number | string, field = "time"): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) throw invalid(`${field} 需要正整数 Unix 秒或时间字符串，收到: ${raw}`);
    return Math.floor(raw);
  }
  const text = String(raw).trim();
  if (!text) throw invalid(`${field} 不能为空`);
  const sec = parseLocalTime(text);
  if (sec === undefined) {
    throw invalid(
      `无法解析 ${field}: ${text}（支持 Unix 秒，或 2026-11-15 02:04 这类本地时间、带偏移的 ISO 8601）`,
    );
  }
  return sec;
}

const billTypes = {
  expense: BILL_TYPE.EXPENSE,
  income: BILL_TYPE.INCOME,
  transfer: BILL_TYPE.TRANSFER,
  credit_repayment: BILL_TYPE.CREDIT_REPAYMENT,
  reimburse_expense: BILL_TYPE.REIMBURSE_EXPENSE,
  debt_interest_in: BILL_TYPE.DEBT_INTEREST_IN,
  loan_interest_out: BILL_TYPE.LOAN_INTEREST_OUT,
  refund: BILL_TYPE.REFUND,
};
const typeNames = new Map<number, string>(Object.entries(billTypes).map(([name, code]) => [code, name]));
const typeLabels: Record<string, string> = {
  expense: "支出",
  income: "收入",
  transfer: "普通转账",
  credit_repayment: "信用还款",
  reimburse_expense: "报销支出",
  debt_interest_in: "借出利息",
  loan_interest_out: "借入利息",
  refund: "退款",
  other: "其他",
};
const zBillType = z.enum(Object.keys(billTypes) as [keyof typeof billTypes, ...(keyof typeof billTypes)[]]);

function invalid(message: string): QianjiError {
  return new QianjiError({ kind: "invalid", message });
}

function matchesQuery(query: string | undefined, id: string, name: string): boolean {
  return !query || id === query || name.toLowerCase().includes(query.toLowerCase());
}

function categoryPaths(categories: Category[]) {
  const lookup = new Map(categories.map(c => [c.bookId + "/" + c.id, c]));
  return categories.map(category => {
    const path = [category.name];
    const seen = new Set([category.id]);
    let parent = category.parentId;
    while (parent !== null && !seen.has(parent)) {
      const item = lookup.get(category.bookId + "/" + parent);
      if (!item) break;
      seen.add(parent);
      path.unshift(item.name);
      parent = item.parentId;
    }
    return {
      categoryId: String(category.id),
      name: category.name,
      bookId: category.bookId,
      type: typeNames.get(category.type),
      parentId: category.parentId === null ? null : String(category.parentId),
      path: path.join(" / "),
      hidden: !!category.hidden
    };
  });
}


const id = z.string().regex(/^\d+$/).describe("目录或查询结果给出的数字字符串 ID");
const bookId = z.string().regex(/^(?:-1|\d+)$/);
const currency = z.enum(["JPY", "CNY"]);
const amount = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/).max(16).describe("账户原币十进制字符串，如 816 或 39.12");
const clock = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?$/)
  .describe("票面日期和时分；可附 UTC 偏移，省略偏移时使用账务时区");
const key = z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/);
const writeRequestId = key.optional().describe("本次操作的稳定键。宿主未提供时必填；重试或补结算时复用原键。");

function resolveWriteKey(meta: Record<string, unknown> | undefined, requestId?: string): string {
  const hostValue = meta?.["qianji/requestId"];
  if (hostValue === undefined) {
    if (requestId === undefined) throw invalid("缺少稳定操作键：请提供参数 requestId 或 _meta[qianji/requestId]。");
    return requestId;
  }
  const hostKey = key.safeParse(hostValue);
  if (!hostKey.success) throw invalid("_meta[qianji/requestId] 格式无效。");
  if (requestId !== undefined && requestId !== hostKey.data) throw invalid("参数 requestId 与 _meta[qianji/requestId] 不一致。");
  return hostKey.data;
}

const sourceShape = {
  accountId: id,
  categoryId: id,
  bookId: bookId.optional(),
  receiptCurrency: currency.describe("票面币种。¥ 可表示 JPY 或 CNY，按票面和消费地点确定。"),
  totalText: z.string().trim().min(1).describe("票面合计原文，如 ¥816。仅填一次。"),
  occurredAt: clock,
  merchant: z.string().trim().min(1),
  items: z.array(object({ name: z.string().trim().min(1), lineTotalText: z.string().trim().min(1).optional() })),
  itemization: z.enum(["complete", "partial"]).optional().describe("明细不全或未列全税费时选 partial；完整行金额会核对合计"),
};
const sourceSchema = object(sourceShape);
const billSchema = z.object({
  type: z.enum(["transfer", "credit_repayment"]).optional(),
  fromAccountId: id.optional(), fromAccount: z.string().optional(), toAccountId: id.optional(),
  amount: z.string(),
  currency: z.string(),
  occurredAt: z.string(),
  remark: z.string(),
  account: z.string().optional(),
  accountId: z.string().optional(),
  category: z.string().optional(),
  categoryId: z.string().optional(),
  toAccount: z.string().optional(),
  toAmount: z.string().optional(),
  toCurrency: z.string().optional(),
});
const writeShape = {
  status: z.enum(["applied", "unknown", "failed", "awaiting_settlement"]),
  requestId: key,
  summary: z.string(),
  billId: id.optional(),
  bill: billSchema.optional(),
  replayed: z.boolean(),
  createdAt: z.string(),
  originalReceipt: sourceSchema.optional(),
  accountCurrency: currency.optional(),
  changedFields: z.array(z.string()).optional(),
  message: z.string().optional(),
  verification: z.object({ found: z.boolean(), mismatches: z.array(z.string()) }).optional(),
  nextCall: z.object({ name: z.string(), arguments: z.record(z.unknown()) }).optional()
};

function presentWrite(r: WriteReceipt, mirror: Mirror) {
  const status = r.status === "already_applied" ? "applied" : r.status;
  const originalReceipt = mirror.originalReceipt(r.billId);
  const bill = r.bill && {
    ...r.bill,
    amount: String(r.bill.amount),
    ...(r.bill.toAmount === undefined ? {} : { toAmount: String(r.bill.toAmount) })
  };
  const action = { add_bill: "已记账", record_receipt: "已记支出", update_bill: "已修改", add_transfer: bill?.type === "credit_repayment" ? "已还款" : "已转账", delete_bill: "已删除" }[r.kind];
  const toPart = bill?.toAccount && ["转入", bill.toAccount, bill.toAmount, bill.toCurrency].filter(Boolean).join(" ");
  const summary = [status === "applied" ? action : status === "unknown" ? "写入待核对" : "写入失败",
  bill && `${bill.amount} ${bill.currency}`, bill?.occurredAt, bill?.account, bill?.category, toPart, bill?.remark].filter(Boolean).join(" · ");
  const nextCall = status === "unknown" ? { name: "qianji_get_write", arguments: { requestId: r.requestId } } :
    r.verified && (!r.verified.found || r.verified.mismatches.length) ? { name: "qianji_sync", arguments: {} } : undefined;
  return {
    status,
    requestId: r.requestId,
    replayed: r.status === "already_applied",
    billId: r.billId,
    createdAt: formatOccurredAt(r.createdAt),
    summary,
    bill,
    originalReceipt,
    changedFields: r.changedFields,
    verification: r.verified,
    message: r.message,
    nextCall
  };
}

function awaiting(requestId: string, stored: StoredReceipt) {
  return {
    status: "awaiting_settlement",
    requestId,
    replayed: false,
    createdAt: formatOccurredAt(stored.createdAt),
    originalReceipt: stored.source,
    accountCurrency: stored.accountCurrency,
    summary: `待补实际扣款（${stored.accountCurrency}），票面 ${stored.source.totalText} ${stored.source.receiptCurrency} 已保存在本地，尚未记账。`
  };
}

const dateRange = {
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:[ T].+)?$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:[ T].+)?$/).optional()
};
const listBillSchema = z.object({
  billId: id,
  bookId,
  type: z.string(),
  amount: z.string(),
  currency: z.string(),
  occurredAt: z.string(),
  remark: z.string(),
  accountId: id.optional(),
  categoryId: id.optional(),
  account: z.string().optional(),
  category: z.string().optional(),
  fromAccountId: id.optional(),
  fromAccount: z.string().optional(),
  toAccountId: id.optional(),
  toAccount: z.string().optional(),
  toCurrency: z.string().optional(),
  toAmount: z.string().optional(),
  originalReceipt: sourceSchema.optional()
});

export function createServer({ service, writeService, mirror, toolProfile = "full" }: { service: QianjiService; writeService: QianjiWriteService; mirror: Mirror; toolProfile?: "full" | "daily"; cwd?: string }) {
  const server = new McpServer({ name: "qianji-mcp-server", version: "0.4.0" }, {
    instructions: [
      "小票用 qianji_record_receipt；手工收支用 qianji_create_bill。先搜索账户和分类，再原样使用 ID。",
      "金额使用账户原币十进制字符串。小票照抄票面总额，只在跨币种结算后补实际扣款。当前完整支持 JPY / CNY。",
      "每次写入用参数 requestId 或宿主 _meta[qianji/requestId] 提供稳定操作键。两处同时提供时必须一致。重试或补结算复用原键，unknown 按 nextCall 查回执。",
      "收到 syncing 后按 retryAfterMs 查询 qianji_status。新增收支等 catalogs.accounts 和目标账本出现在 catalogs.categoryBooks，转账只等账户；首次历史查询和修改、删除等 mirror.initialSyncComplete。就绪后重试原调用。",
    ].join("\n")
  });
  const done = (r: WriteReceipt) => {
    const payload = presentWrite(r, mirror);
    if (toolProfile === "daily" && payload.nextCall?.name === "qianji_sync") {
      payload.nextCall = undefined;
      payload.summary += " · 回读尚未核实，请在完整工具配置中同步核对。";
    }
    return result(payload, payload.summary);
  };
  server.registerTool("qianji_record_receipt", {
    description: "从一张消费小票记一笔支出，照抄商户、票面时间和总额。跨币种实扣未知时只保存待结算小票。",
    inputSchema: object({ ...sourceShape, requestId: writeRequestId, chargedAmount: amount.optional().describe("仅跨币种时填写银行卡实际扣款；未知时省略") }),
    outputSchema: writeShape,
    annotations: WRITE,
  }, (args, extra) => run(async () => {
    const { requestId, chargedAmount, ...source } = args;
    const r = await writeService.recordReceipt(source, chargedAmount, resolveWriteKey(extra._meta, requestId), parseClock(source.occurredAt));
    if (r.status !== "awaiting_settlement") return done(r);
    const payload = awaiting(r.requestId, r);
    return result(payload, payload.summary);
  }));
  server.registerTool("qianji_create_bill", {
    description: "手工记一笔收入或支出。按账户原币填金额，小票改用 qianji_record_receipt。",
    inputSchema: object({
      requestId: writeRequestId,
      type: z.enum(["expense", "income"]),
      accountId: id,
      categoryId: id,
      bookId: bookId.optional(),
      amount,
      occurredAt: clock.optional(),
      remark: z.string().optional()
    }),
    outputSchema: writeShape,
    annotations: WRITE,
  }, (a, e) => run(async () => done(await writeService.addBill({
    type: a.type,
    account: a.accountId,
    category: a.categoryId,
    bookId: a.bookId,
    amount: a.amount,
    time: a.occurredAt ? parseClock(a.occurredAt) : undefined,
    remark: a.remark,
    requestId: resolveWriteKey(e._meta, a.requestId)
  }))));
  server.registerTool("qianji_create_transfer", {
    description: "记录普通转账或信用还款。跨币种须填写实际到账金额，两类均排除在收支金额之外。",
    inputSchema: object({
      requestId: writeRequestId,
      fromAccountId: id,
      toAccountId: id,
      fromAmount: amount,
      toAmount: amount.optional(),
      bookId: bookId.optional(),
      occurredAt: clock.optional(),
      remark: z.string().optional(),
      type: z.enum(["transfer", "credit_repayment"]).default("transfer").describe("transfer 普通转账；credit_repayment 信用还款，仅可转入 isCreditAccount=true 的账户。")
    }),
    outputSchema: writeShape,
    annotations: WRITE,
  }, (a, e) => run(async () => done(await writeService.addTransfer({
    fromAccount: a.fromAccountId,
    toAccount: a.toAccountId,
    amount: a.fromAmount,
    targetAmount: a.toAmount,
    bookId: a.bookId,
    time: a.occurredAt ? parseClock(a.occurredAt) : undefined,
    remark: a.remark,
    type: a.type,
    requestId: resolveWriteKey(e._meta, a.requestId)
  }))));
  server.registerTool("qianji_update_bill", {
    description: "修改一笔收支账单，changes 只填要修改的字段。换到不同币种的账户须同时提供实际金额。",
    inputSchema: object({
      requestId: writeRequestId,
      billId: id,
      changes: object({
        accountId: id.optional(),
        categoryId: id.optional(),
        amount: amount.optional(),
        occurredAt: clock.optional(),
        remark: z.string().optional()
      })
    }),
    outputSchema: writeShape,
    annotations: EDIT,
  }, ({ billId, changes: c, requestId }, e) => run(async () => done(await writeService.updateBill({
    billId,
    account: c.accountId,
    category: c.categoryId,
    amount: c.amount,
    time: c.occurredAt ? parseClock(c.occurredAt) : undefined,
    remark: c.remark,
    requestId: resolveWriteKey(e._meta, requestId)
  }))));
  server.registerTool("qianji_delete_bill", {
    description: "根据确认过的账单 ID 删除账单，返回删除前的摘要。",
    inputSchema: object({ billId: id, requestId: writeRequestId }),
    outputSchema: writeShape,
    annotations: EDIT
  }, ({ billId, requestId }, e) => run(async () => done(await writeService.deleteBill({ billId, requestId: resolveWriteKey(e._meta, requestId) }))));
  server.registerTool("qianji_get_write", {
    description: "用操作键查询单笔写入或待结算小票。未知状态触发回读核对。",
    inputSchema: object({ requestId: key }),
    outputSchema: writeShape,
    annotations: READ
  }, ({ requestId }) => run(async () => {
    const source = mirror.receiptSource(requestId);
    if (source && !mirror.getWriteLog(requestId)) {
      const payload = awaiting(requestId, source);
      return result(payload, payload.summary);
    }
    return done(await writeService.getReceipt(requestId));
  }));
  server.registerTool("qianji_list_writes", {
    description: "按时间列最近的写入回执和本地待结算小票。",
    inputSchema: object({ limit: z.number().int().min(1).max(100).default(10) }),
    outputSchema: { writes: z.array(z.object(writeShape)) },
    annotations: READ
  }, ({ limit }) => run(() => {
    const writes = [...writeService.listReceipts(limit).map(r => presentWrite(r, mirror)),
      ...mirror.pendingReceiptIds(limit).map(k => awaiting(k, mirror.receiptSource(k)!))];
    writes.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return result({ writes: writes.slice(0, limit) });
  }));
  server.registerTool("qianji_list_books", {
    description: "搜索账本，返回可用于记账的 bookId 与默认账本。",
    inputSchema: object({ query: z.string().optional() }),
    outputSchema: { defaultBookId: bookId, books: z.array(z.object({ bookId, name: z.string() })) },
    annotations: READ,
  }, ({ query }) => run(async () => result({
    defaultBookId: service.defaultBookId,
    books: (await service.listBooks())
      .filter(b => matchesQuery(query, b.id, b.name)).map(b => ({ bookId: b.id, name: b.name }))
  })));
  server.registerTool("qianji_search_categories", {
    description: "按账本、收支类型和名称搜索分类，选择具体路径后将 categoryId 传给写工具。",
    inputSchema: object({ query: z.string().optional(), bookId: bookId.optional(), type: z.enum(["expense", "income"]).optional() }),
    outputSchema: {
      categories: z.array(z.object({
        categoryId: id,
        bookId,
        name: z.string(),
        path: z.string(),
        type: z.enum(["expense", "income"]),
        parentId: id.nullable(),
        hidden: z.boolean()
      }))
    },
    annotations: READ,
  }, a => run(async () => result({
    categories: categoryPaths(await service.listCategories(a.bookId))
      .filter(c => (!a.type || a.type === c.type) && matchesQuery(a.query, c.categoryId, c.path))
  })));
  server.registerTool("qianji_search_accounts", {
    description: "按名称或 ID 搜索支付账户，返回 accountId、账户币种与原币余额。默认隐藏归档账户。",
    inputSchema: object({ query: z.string().optional(), includeArchived: z.boolean().optional() }),
    outputSchema: {
      accounts: z.array(z.object({
        accountId: id,
        name: z.string(),
        currency: z.string(),
        archived: z.boolean(),
        isCreditAccount: z.boolean().nullable().describe("true 表示信用账户，可接收信用还款；null 表示上游未提供账户类型。"),
        balance: z.string().optional()
      }))
    },
    annotations: READ,
  }, a => run(async () => result({
    accounts: (await service.listAssets()).filter(x => (a.includeArchived || !x.raw?._archived) && matchesQuery(a.query, String(x.id), x.name))
      .map(x => ({
        accountId: String(x.id),
        name: x.name,
        currency: x.raw?.currency || "未标注",
        archived: !!x.raw?._archived,
        isCreditAccount: isCreditAccount(x.type),
        balance: x.balanceCents === undefined ? undefined : String(x.balanceCents / 100)
      }))
  })));
  server.registerTool("qianji_list_bills", {
    description: "按日期、账本、账户、币种、分类、类型或关键词查询账单。普通转账与信用还款返回转出和转入账户；amount/currency 始终按转出端，toAmount 为已知的实际到账金额。",
    inputSchema: object({
      ...dateRange,
      bookId: bookId.optional(),
      categoryId: id.optional(),
      accountId: id.optional().describe("收支匹配记账账户；转账与信用还款匹配任一端，每笔只返回一次。"),
      types: z.array(zBillType).optional().describe("transfer 仅普通转账；credit_repayment 仅信用还款（转账子类型）；查两类流水时同时传两项。"),
      keyword: z.string().optional(),
      currency: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(50),
      cursor: z.string().optional()
    }),
    outputSchema: {
      bills: z.array(listBillSchema),
      nextCursor: z.string().optional(),
      range: z.string(),
      timeZone: z.string(),
      totalHint: z.string()
    },
    annotations: READ,
  }, a => run(async () => {
    const range = resolveRange(a);
    const page = await service.listBills({
      bookId: a.bookId,
      categoryId: a.categoryId,
      assetId: a.accountId,
      fromTime: range.fromTime,
      toTime: range.toTime,
      keyword: a.keyword,
      currency: a.currency,
      types: a.types?.map(t => billTypes[t]),
      limit: a.limit,
      cursor: a.cursor ? decodeCursor(a.cursor) : undefined
    });
    return result({
      ...page,
      range: range.text,
      timeZone: timeZoneName(),
      bills: page.bills.map(b => ({
        billId: b.id,
        bookId: b.bookId,
        amount: String(b.moneyCents / 100),
        currency: b.currency,
        type: typeNames.get(b.type) ?? "other",
        occurredAt: formatOccurredAt(b.time),
        remark: b.remark,
        account: b.assetName,
        category: b.cateName,
        accountId: b.assetId < 0 ? undefined : String(b.assetId),
        fromAccountId: b.fromAccountId, fromAccount: b.fromAccount,
        toAccountId: b.toAccountId, toAccount: b.toAccount,
        toCurrency: b.toCurrency, toAmount: b.toAmount,
        categoryId: b.cateId < 0 ? undefined : String(b.cateId),
        originalReceipt: mirror.originalReceipt(b.id)
      }))
    });
  }));
  const dimension = z.enum(["category", "day", "month", "asset", "type"]);
  const basis = z.enum(["account", "receipt"]);
  const excludedByType = z.object({ transfer: z.number(), creditRepayment: z.number(), other: z.number() });
  server.registerTool("qianji_get_stats", {
    description: "basis=\"account\" 按原币统计收支，支持按 bookId、accountId、currency 筛选。普通转账、信用还款及其他非收支流水计入 excludedCount 和 excludedByType，仅在 dimension=\"type\" 的 buckets 中展示（category/asset/day/month 分桶仅含收支）。basis=\"receipt\" 仅统计已入账的本地小票。",
    inputSchema: object({
      ...dateRange,
      bookId: bookId.optional(),
      accountId: id.optional().describe("按账户筛选；收支匹配记账账户，转账与信用还款匹配任一端并计入排除计数。"),
      currency: z.string().optional(),
      dimension: dimension.default("category"),
      basis: basis.default("account"),
      includeBaseEstimate: z.boolean().optional().describe("以查询时可用汇率估值，返回报价日期及未折算笔数")
    }),
    outputSchema: {
      basis,
      dimension,
      count: z.number(),
      excludedCount: z.number(),
      excludedByType,
      range: z.string(),
      timeZone: z.string(),
      totalsByCurrency: z.record(z.object({ expense: z.string(), income: z.string(), count: z.number(), excludedCount: z.number(), excludedByType })),
      buckets: z.array(z.object({
        key: z.string(),
        label: z.string(),
        kind: z.string(),
        amount: z.string(),
        currency: z.string(),
        count: z.number()
      })),
      baseEstimate: z.object({
        currency,
        expense: z.string(),
        income: z.string(),
        quoteTimes: z.record(z.string()),
        unavailableCount: z.number()
      }).optional()
    },
    annotations: READ,
  }, a => run(async () => {
    const range = resolveRange(a.month || a.from || a.to ? a : { month: calendarDateFormatter().format(Date.now()).slice(0, 7) });
    const stats = await service.stats({
      dimension: a.dimension,
      basis: a.basis,
      bookId: a.bookId,
      accountId: a.accountId,
      currency: a.currency,
      fromTime: range.fromTime,
      toTime: range.toTime
    });
    return result({
      basis: a.basis,
      dimension: a.dimension,
      count: stats.count,
      excludedCount: stats.excludedCount,
      excludedByType: stats.excludedByType,
      range: range.text,
      timeZone: timeZoneName(),
      totalsByCurrency: Object.fromEntries(Object.entries(stats.totalsByCurrency).map(([cur, t]) => [cur, {
        expense: String(t.expenseCents / 100),
        income: String(t.incomeCents / 100),
        count: t.count,
        excludedCount: t.excludedCount, excludedByType: t.excludedByType
      }])),
      buckets: stats.buckets.map(({ totalCents, ...b }) => {
        const key = a.dimension === "type" ? typeNames.get(Number(b.key)) ?? "other" : b.key;
        return { ...b, key, label: a.dimension === "type" ? typeLabels[key] ?? "其他" : b.label, amount: String(totalCents / 100) };
      }),
      baseEstimate: a.includeBaseEstimate ? await service.estimateBase(stats.totalsByCurrency) : undefined
    });
  }));
  server.registerTool("qianji_status", {
    description: "检查本地镜像规模、首次同步状态、账务时区和当前登录状态。本工具离线可用。",
    inputSchema: object({}),
    outputSchema: {
      timeZone: z.string(),
      defaultBookId: bookId,
      catalogsReady: z.boolean(),
      catalogs: z.object({ books: z.array(bookId), accounts: z.boolean(), categoryBooks: z.array(bookId) }).optional(),
      sync: z.object({
        jobId: z.string(), phase: z.enum(["login", "catalogs", "bills", "complete", "truncated", "failed"]),
        pages: z.number(), billsSeen: z.number(), billsDeleted: z.number(),
        lastProgressAt: z.string(), error: z.string().optional(), catalogError: z.string().optional(),
        durationsMs: z.object({ login: z.number().optional(), catalogs: z.number().optional(), bills: z.number().optional() })
      }).optional(),
      loginStatus: z.enum(["verified", "unchecked"]),
      mirror: z.object({
        books: z.number(),
        categories: z.number(),
        assets: z.number(),
        bills: z.number(),
        initialSyncComplete: z.boolean(),
        lastSyncedAt: z.string().optional()
      })
    },
    annotations: { ...READ, openWorldHint: false }
  }, () => run(async () => {
    const s = await service.status();
    const { books, categories, assets, bills, initialSyncComplete, lastSyncAt } = s.mirror;
    return result({
      timeZone: s.timeZone,
      defaultBookId: s.defaultBookId,
      loginStatus: s.loginStatus,
      catalogsReady: s.catalogsReady,
      catalogs: s.catalogs,
      sync: s.sync,
      mirror: {
        books,
        categories,
        assets,
        bills,
        initialSyncComplete,
        lastSyncedAt: lastSyncAt === undefined ? undefined : formatOccurredAt(lastSyncAt)
      }
    });
  }));
  if (toolProfile === "daily") return server;
  server.registerTool("qianji_probe", {
    description: "检查上游协议是否可达。mode=login 时额外验证配置的账号。",
    inputSchema: object({ mode: z.enum(["protocol", "login"]).default("protocol") }),
    outputSchema: {
      protocolReachable: z.boolean(),
      loginStatus: z.enum(["unchecked", "verified", "failed"]),
      notes: z.array(z.string())
    },
    annotations: READ
  }, ({ mode }) => run(async () => {
    const p = await service.probe({ withCredentials: mode === "login" });
    return result({
      protocolReachable: p.protocolReachable ?? p.ok,
      loginStatus: p.loginStatus ?? (mode === "login" && p.ok ? "verified" : "unchecked"),
      notes: p.notes ?? []
    });
  }));
  server.registerTool("qianji_sync", {
    description: "拉取账单并刷新本地镜像。complete 表示是否翻完全部页。",
    inputSchema: object({
      mode: z.enum(["full", "incremental"]).default("incremental"),
      maxPages: z.number().int().min(1).max(PAGE_HARD_CAP).optional(),
      refreshCatalogs: z.boolean().optional()
    }),
    outputSchema: {
      complete: z.boolean(),
      pages: z.number(),
      billsSeen: z.number(),
      billsDeleted: z.number(),
      nextAction: z.string(),
      status: z.literal("syncing").optional(), jobId: z.string().optional(), retryAfterMs: z.number().optional(),
      nextCall: z.object({ name: z.literal("qianji_status"), arguments: z.object({}) }).optional()
    },
    annotations: { ...READ, readOnlyHint: false, destructiveHint: false }
  }, a => run(async () => {
    const s = await service.syncForTool({ full: a.mode === "full", maxPages: a.maxPages, refreshCatalogs: a.refreshCatalogs });
    if ("syncing" in s) return result({ complete: false, status: "syncing", jobId: s.jobId,
      pages: s.pages, billsSeen: s.billsSeen, billsDeleted: s.billsDeleted, retryAfterMs: 2000,
      nextAction: "poll_status", nextCall: { name: "qianji_status", arguments: {} } });
    return result({
      complete: !s.truncated,
      pages: s.pages,
      billsSeen: s.billsSeen,
      billsDeleted: s.billsDeleted,
      nextAction: s.truncated ? "increase_max_pages_and_sync" : "none"
    });
  }));
  return server;
}
