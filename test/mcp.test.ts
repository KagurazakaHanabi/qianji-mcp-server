import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { Config } from "../src/config.js";
import { CLIENT_PROFILES } from "../src/core/protocol.js";
import { messageWriteCall, writeMetadata } from "../src/host-metadata.js";
import { createServer } from "../src/mcp/server.js";
import { Mirror } from "../src/mirror.js";
import { QianjiService } from "../src/services/qianji-service.js";
import { QianjiWriteService } from "../src/services/write-service.js";
import { FixturePort, fixtureDir } from "./support/fixture-port.js";

function testConfig(dbPath: string): Config {
  return {
    email: "fixture@example.com",
    pwdHash: "e10adc3949ba59abbe56e057f20f883e",
    baseUrl: "https://fixture.invalid",
    baseUrls: ["https://fixture.invalid"],
    region: "cn" as const,
    line: "client-api" as const,
    lineFallback: false,
    dbPath,
    defaultBookId: "-1",
    timeoutMs: 1000,
    devname: "qianji-mcp-server-test",
    profile: CLIENT_PROFILES["4.5.1b3"]!,
  };
}

function textOf(res: unknown): string {
  const first = (res as { content?: Array<{ type: string; text?: string }> }).content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    assert.fail("工具应返回 text 内容");
  }
  return first.text;
}

describe("MCP 层（内存传输）", () => {
  let dir: string;
  let service: QianjiService;
  let port: FixturePort;
  let server: ReturnType<typeof createServer>;
  let client: Client;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "qianji-mcp-server-"));
    const dbPath = join(dir, "mcp.db");
    const mirror = new Mirror(dbPath);
    const cfg = testConfig(dbPath);
    port = new FixturePort(fixtureDir());
    // 慢同步用例通过夹具控制放行时机，使用独立的短等待预算。
    service = new QianjiService(cfg, port, mirror, 750);
    const writeService = new QianjiWriteService(cfg, port, mirror, service, { separator: "　", itemSeparator: "　", aliases: { SampleMart: "コンビニ" } });
    server = createServer({ service, writeService, mirror });
    client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    service.dispose();
    rmSync(dir, { recursive: true, force: true });
  });


  const account = "1000000003002";
  const requestId = "msg-123.receipt-1.add";
  const source = {
    accountId: account,
    categoryId: "777",
    receiptCurrency: "JPY",
    totalText: "¥816",
    occurredAt: "2026-12-05T12:00:00+09:00",
    merchant: "SampleMart 中央店",
    items: [
      { name: "弁当A", lineTotalText: "450" }, { name: "お茶", lineTotalText: "150" },
      { name: "お菓子", lineTotalText: "216" }]
  };
  const note = "SampleMart 弁当A+お茶+お菓子";
  const remark = "コンビニ　弁当A　お茶　お菓子";

  it("冷启动慢于工具等待预算：目录未好不发小票，目录就绪后可写一次，历史读等到末页", async () => {
    await client.listTools();
    let releaseLogin!: () => void, releaseLastPage!: () => void, reachedLastPage!: () => void;
    const loginGate = new Promise<void>(resolve => { releaseLogin = resolve; });
    const pageGate = new Promise<void>(resolve => { releaseLastPage = resolve; });
    const atLastPage = new Promise<void>(resolve => { reachedLastPage = resolve; });
    const login = port.login.bind(port), pull = port.syncPull.bind(port);
    let logins = 0;
    port.login = async () => { logins++; await loginGate; return login(); };
    port.syncPull = async input => {
      if (input.lastTimes["-1"] === 0 && input.pageSign) { reachedLastPage(); await pageGate; }
      return pull(input);
    };
    const receipt = { ...source, categoryId: "1001", accountId: "3001", requestId };
    try {
      const [blocked, sync] = await Promise.all([call("record_receipt", receipt), success("sync")]);
      assert.equal(blocked.isError, true);
      const pending = JSON.parse(textOf(blocked));
      assert.equal(pending.status, "syncing");
      assert.equal(pending.nextCall.name, "qianji_status");
      assert.ok(pending.retryAfterMs > 0);
      assert.equal(sync.status, "syncing");
      assert.equal(sync.jobId, pending.jobId);
      assert.equal(logins, 1);
      assert.equal((await success("status")).catalogsReady, false);
      releaseLogin();
      await atLastPage;
      assert.equal(port.billSyncCalls.length, 0); // 后台登录成功也不会代发之前的小票
      const status = await success("status");
      assert.equal(status.sync.phase, "bills");
      assert.equal(status.sync.pages, 1);
      assert.equal(status.catalogsReady, true);
      assert.equal(status.mirror.initialSyncComplete, false);
      assert.ok((await success("search_accounts")).accounts.length);
      const applied = await success("record_receipt", receipt);
      const replay = await success("record_receipt", receipt);
      assert.equal(applied.status, "applied");
      assert.equal(replay.billId, applied.billId);
      assert.equal(port.billSyncCalls.length, 1);
      for (const response of await Promise.all([call("get_stats"), call("list_bills")])) {
        assert.equal(response.isError, true);
        assert.equal(JSON.parse(textOf(response)).jobId, sync.jobId);
        assert.equal(response.structuredContent, undefined);
      }
      const finished = service.sync();
      releaseLastPage();
      await finished;
      const complete = await success("status");
      assert.equal(complete.sync.phase, "complete");
      assert.equal(complete.sync.pages, 2);
      assert.equal(complete.mirror.initialSyncComplete, true);
      assert.ok(complete.sync.durationsMs.bills >= 0);
      assert.equal((await success("list_bills")).bills.length, 3);
      assert.equal(port.syncCalls.filter(c => c.lastTimes["-1"] === 0).length, 2);
    } finally { releaseLogin(); releaseLastPage(); }
  });
  async function catalog() {
    await service.sync();
    service.mirror.upsertAssets([{ id: Number(account), bookId: "-1", name: "SampleCard (0000)", raw: { currency: "JPY" } }]);
    service.mirror.upsertCategories([{ id: 777, bookId: "-1", name: "午饭", type: 0, parentId: null }]);
  }
  const call = (name: string, args: Record<string, unknown> = {}, operation?: string) =>
    client.callTool({ name: "qianji_" + name, arguments: args, ...(operation && { _meta: { "qianji/requestId": operation } }) });
  async function success(name: string, args: Record<string, unknown> = {}, operation?: string) {
    const r = await call(name, args, operation);
    assert.notEqual(r.isError, true, textOf(r));
    return JSON.parse(JSON.stringify(r.structuredContent));
  }
  async function rejected(name: string, args: Record<string, unknown>, operation?: string, pattern?: RegExp) {
    const r = await call(name, args, operation);
    assert.equal(r.isError, true, textOf(r));
    if (pattern) assert.match(textOf(r), pattern);
  }
  it("15 个工具均有严格输入和结构化输出，没有旧写入工具和参数别名", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name.slice(7)).sort(), ["create_bill", "create_transfer", "delete_bill", "get_stats", "get_write", "list_bills", "list_books",
      "list_writes", "probe", "record_receipt", "search_accounts", "search_categories", "status", "sync", "update_bill"].sort());
    for (const t of tools) {
      assert.equal(t.inputSchema.additionalProperties, false);
      assert.ok(t.outputSchema, t.name);
      if (t.name.endsWith("delete_bill") || t.name.endsWith("update_bill")) assert.equal(t.annotations?.destructiveHint, true);
    }
    for (const name of ["add_bill", "list_assets", "add_transfer"]) await rejected(name, {}, undefined, /not found/i);
    await rejected("get_write", { limit: 5 });
    await rejected("probe", { withCredentials: true });
    await rejected("sync", { full: true });
    assert.equal(port.rawBillSyncCalls.length, 0);
  });

  for (const [label, args] of [
    ["第一次", { type: 0, amount: 81600, cateName: "午饭", assetName: "SampleCard (0000)", note, date: "2026-12-05" }],
    ["第二次", { amount: 81600, account, category: "午饭", note: note + " 算明天午饭", type: "expense", date: "2026-12-05" }],
  ] as const) {
    it("示例小票" + label + "错误调用被拒，旧名和新版入口均为零推送", async () => {
      await catalog();
      for (const name of ["add_bill", "record_receipt", "create_bill"]) await rejected(name, args, requestId);
      assert.equal(port.rawBillSyncCalls.length, 0);
      assert.deepEqual((await success("list_writes")).writes, []);
    });
  }
  it("示例小票正确调用只录一次 816 JPY；同键、回读和改备注保留原票面", async () => {
    await catalog();
    const r = await call("record_receipt", source, requestId);
    assert.notEqual(r.isError, true, textOf(r));
    assert.match(textOf(r), /816 JPY/);
    const first = JSON.parse(JSON.stringify(r.structuredContent));
    assert.equal(first.status, "applied");
    assert.equal(first.verification.found, true);
    assert.equal(first.bill.amount, "816");
    assert.equal(first.bill.currency, "JPY");
    assert.equal(first.bill.remark, remark);
    assert.equal(Date.parse(first.bill.occurredAt), 1796439600000);
    assert.equal(port.billSyncCalls[0]!.bills![0]!.money, 816);
    assert.equal(port.billSyncCalls[0]!.bills![0]!.assetid, Number(account));
    assert.equal((await success("record_receipt", source, requestId)).replayed, true);
    assert.equal(port.rawBillSyncCalls.length, 1);
    const edit = await success("update_bill", { billId: first.billId, changes: { remark: "已核对" } }, "edit");
    assert.equal(edit.bill.amount, "816");
    assert.equal(edit.bill.occurredAt, first.bill.occurredAt);
    assert.deepEqual(edit.changedFields, ["remark"]);
    assert.equal(edit.originalReceipt.totalText, "¥816");
    const original = await success("get_write", { requestId });
    assert.equal(original.bill.remark, remark);
    const deleted = await success("delete_bill", { billId: first.billId }, "delete");
    assert.equal(deleted.bill.amount, "816");
    assert.equal(deleted.bill.remark, "已核对");
    assert.equal((await success("get_stats", { basis: "receipt", month: "2026-12" })).count, 0);
  });
  it("票面行合计独立挡住百倍错误；支持折扣、税费与不完整的明细", async () => {
    await catalog();
    await rejected("record_receipt", { ...source, totalText: "¥81,600" }, requestId, /合计/);
    await rejected("record_receipt", { ...source, amount: "81600" }, requestId, /totalText/);
    await rejected("record_receipt", { ...source, chargedAmount: "816" }, requestId, /同币种/);
    await rejected("record_receipt", { ...source, totalText: "CNY 816" }, requestId, /JPY/);
    await rejected("record_receipt", { ...source, occurredAt: "2026-12-05" }, requestId);
    await rejected("record_receipt", { ...source, receiptCurrency: "KWD" }, requestId);
    await rejected("record_receipt", { ...source, totalText: "815.6" }, requestId, /精度/);
    await rejected("record_receipt", { ...source, items: [], itemization: "complete" }, requestId);
    assert.equal(port.rawBillSyncCalls.length, 0);
    await success("record_receipt", {
      ...source,
      totalText: "￥８１１",
      items: [...source.items, { name: "折扣", lineTotalText: "-10" }, { name: "税", lineTotalText: "5" }]
    }, requestId);
    await success("record_receipt", { ...source, itemization: "partial", items: [source.items[0]] }, "partial");
    assert.equal(port.rawBillSyncCalls.length, 2);
  });
  it("跨币种小票持久化待结算；同一原键补实扣，账单与票面分别统计", async () => {
    await catalog();
    const cross = { ...source, accountId: "3000" };
    const pending = await success("record_receipt", cross, requestId);
    assert.equal(pending.status, "awaiting_settlement");
    assert.equal(pending.accountCurrency, "CNY");
    assert.equal(pending.billId, undefined);
    assert.equal((await success("list_writes")).writes[0].status, "awaiting_settlement");
    assert.equal((await success("get_write", { requestId })).originalReceipt.totalText, "¥816");
    assert.equal((await success("get_stats", { basis: "receipt", month: "2026-12" })).count, 0);
    const reopened = new Mirror(service.mirror.path);
    try { assert.equal(reopened.receiptSource(requestId)?.source.totalText, "¥816"); } finally { reopened.close(); }
    await rejected("record_receipt", { ...cross, merchant: "不同" }, requestId, /操作键/);
    await rejected("create_bill", { type: "expense", categoryId: "777", accountId: "3000", amount: "39.12" }, requestId, /操作键/);
    assert.equal(port.rawBillSyncCalls.length, 0);
    const finished = await success("record_receipt", { ...pending.originalReceipt, chargedAmount: "39.12" }, requestId);
    assert.equal(finished.bill.amount, "39.12");
    assert.equal(finished.bill.currency, "CNY");
    assert.equal(finished.originalReceipt.receiptCurrency, "JPY");
    assert.equal(port.billSyncCalls[0]!.bills![0]!.money, 39.12);
    assert.equal((await success("record_receipt", cross, requestId)).replayed, true);
    await rejected("record_receipt", { ...cross, chargedAmount: "39.13" }, requestId, /requestId/);
    assert.equal(port.rawBillSyncCalls.length, 1);
    const query = { month: "2026-12" };
    assert.equal((await success("get_stats", query)).totalsByCurrency.CNY.expense, "39.12");
    const stats = await success("get_stats", { ...query, basis: "receipt", includeBaseEstimate: true });
    assert.equal(stats.totalsByCurrency.JPY.expense, "816");
    assert.equal(stats.count, 1);
    assert.equal(stats.baseEstimate.expense, "816");
    const listed = (await success("list_bills", { ...query, types: ["expense"] })).bills[0];
    assert.equal(listed.amount, "39.12");
    assert.equal(listed.originalReceipt.totalText, "¥816");
    assert.equal(listed.moneyCents, undefined);
    assert.equal((await success("list_writes")).writes.length, 1);
  });
  it("识别带单位的日元、人民币和负数折扣，冲突币种或不存在的日期均拒绝", async () => {
    await catalog();
    const jp = {...source, totalText: "８１６円", items: [{name:"商品",lineTotalText:"JPY 826"},{name:"优惠",lineTotalText:"￥-10"}]};
    assert.equal((await success("record_receipt", jp, requestId)).bill.amount, "816");
    const cn = {...source, accountId:"3000", receiptCurrency:"CNY", totalText:"人民币 39.12 元", items:[]};
    assert.equal((await success("record_receipt", cn, "cn")).bill.amount, "39.12");
    await rejected("record_receipt", {...cn,totalText:"JPY 39元"}, "bad");
    await rejected("record_receipt", {...source,occurredAt:"2026-02-30T00:08:00+09:00"}, "bad");
    assert.equal(port.rawBillSyncCalls.length, 2);
  });

  it("人民币小票用日元卡，按实际日元扣款；人民币账户同币种精确到分", async () => {
    await catalog();
    const cn = { ...source, receiptCurrency: "CNY", totalText: "CNY 39.12", items: [] };
    const paid = await success("record_receipt", { ...cn, chargedAmount: "816" }, requestId);
    assert.equal(paid.bill.amount, "816");
    assert.equal(paid.bill.currency, "JPY");
    const local = await success("record_receipt", { ...cn, accountId: "3000" }, "local");
    assert.equal(local.bill.amount, "39.12");
    assert.equal((await success("get_stats", { basis: "receipt", month: "2026-12" })).totalsByCurrency.CNY.expense, "78.24");
  });
  it("手工金额和跨币种到账都按账户校验；换币种缺实扣、空修改和超精度不推送", async () => {
    await catalog();
    const manual = { type: "expense", accountId: account, categoryId: "777", amount: "816" };
    await rejected("create_bill", manual, undefined, /requestId/);
    await rejected("create_bill", { ...manual, amount: "1.4" }, requestId, /精度/);
    await rejected("create_bill", { ...manual, accountId: "3000", amount: "1.234" }, requestId);
    await rejected("create_bill", { ...manual, accountId: "SampleCard" }, requestId);
    await rejected("create_transfer", { fromAccountId: "3000", toAccountId: account, fromAmount: "39.12" }, "transfer", /实际到账/);
    await rejected("create_transfer", { fromAccountId: "3001", toAccountId: account, fromAmount: "100", toAmount: "90" }, "transfer", /必须等于/);
    assert.equal(port.rawBillSyncCalls.length, 0);
    const one = await success("create_bill", manual, requestId);
    await rejected("update_bill", { billId: one.billId, changes: {} }, "edit", /修改字段/);
    await rejected("update_bill", { billId: one.billId, changes: { accountId: "3000" } }, "edit", /原币金额/);
    await rejected("delete_bill", { billId: one.billId }, requestId, /requestId/);
    const transfer = await success("create_transfer", { fromAccountId: "3000", toAccountId: account, fromAmount: "39.12", toAmount: "816" }, "transfer");
    assert.equal(transfer.bill.toAmount, "816");
    assert.equal(transfer.bill.toCurrency, "JPY");
    assert.equal(port.rawBillSyncCalls.length, 2);
  });
  it("信用账户按资产大类识别，信用还款在推送前检查目标账户", async () => {
    await catalog();
    const { accounts } = await success("search_accounts");
    const creditFlag = (id: string) => accounts.find((a: {accountId: string}) => a.accountId === id).isCreditAccount;
    assert.equal(creditFlag("3001"), true);
    assert.equal(creditFlag("3000"), false);
    assert.equal(creditFlag(account), null);
    const args = { fromAccountId: "3001", fromAmount: "100", type: "credit_repayment" };
    await rejected("create_transfer", { ...args, toAccountId: "3000", toAmount: "5" }, "invalid-account", /信用账户/);
    await rejected("create_transfer", { ...args, toAccountId: account }, "unknown-account", /信用账户/);
    await rejected("create_transfer", { ...args, toAccountId: "3001", notCounted: true }, "removed");
    await rejected("create_transfer", { fromAccountId: "3000", toAccountId: "3001", fromAmount: "10", toAmount: "200", type: "not_counted" }, "old-enum");
    assert.equal(port.rawBillSyncCalls.length, 0);
  });

  it("两端查询普通转账与还款，分币种排除计数且不产生虚假的账户收支", async () => {
    await catalog();
    const args = { fromAccountId: "3000", toAccountId: "3001", fromAmount: "25.50", toAmount: "500",
      occurredAt: "2026-12-01T12:00:00+09:00" };
    const transfer = await success("create_transfer", args, "ordinary");
    const repayment = await success("create_transfer", { ...args, type: "credit_repayment" }, "repayment");
    assert.equal(repayment.bill.type, "credit_repayment");
    assert.equal((await success("create_transfer", { ...args, type: "transfer" }, "ordinary")).replayed, true);
    await rejected("create_transfer", { ...args, type: "credit_repayment" }, "ordinary", /requestId 已用于不同/);
    assert.deepEqual(port.billSyncCalls.map(call => call.bills?.[0]?.type), [2, 3]);
    const range = { from: "2026-12-01", to: "2026-12-01" };
    for (const accountId of ["3000", "3001"]) {
      const both = await success("list_bills", { ...range, accountId, types: ["transfer", "credit_repayment"] });
      assert.deepEqual(both.bills.map((b: { billId: string }) => b.billId).sort(), [transfer.billId, repayment.billId].sort());
      for (const b of both.bills) {
        assert.equal(b.fromAccountId, "3000");
        assert.equal(b.fromAccount, "支付宝");
        assert.equal(b.toAccountId, "3001");
        assert.equal(b.toAccount, "招商银行");
        assert.equal(b.amount, "25.5");
        assert.equal(b.currency, "CNY");
        assert.equal(b.toAmount, "500");
        assert.equal(b.toCurrency, "JPY");
      }
    }
    assert.equal((await success("list_bills", { ...range, accountId: account })).bills.length, 0);
    for (const [type, billId] of [["transfer", transfer.billId], ["credit_repayment", repayment.billId]]) {
      const { bills } = await success("list_bills", { ...range, types: [type] });
      assert.equal(bills.length, 1);
      assert.equal(bills[0].billId, billId);
    }
    const byAccount = await success("get_stats", { ...range, dimension: "asset" });
    assert.equal(byAccount.count, 2);
    assert.equal(byAccount.excludedCount, 2);
    assert.deepEqual(byAccount.excludedByType, { transfer: 1, creditRepayment: 1, other: 0 });
    assert.deepEqual(byAccount.totalsByCurrency, { CNY: { count: 2, income: "0", expense: "0", excludedCount: 2,
      excludedByType: byAccount.excludedByType } });
    assert.deepEqual(byAccount.buckets, []);
    const byType = await success("get_stats", { ...range, dimension: "type" });
    assert.deepEqual(byType.buckets.map((b: {label: string}) => b.label).sort(), ["普通转账", "信用还款"].sort());
    for (const dim of ["category", "day", "month", "asset"] as const) {
      assert.deepEqual((await success("get_stats", { ...range, dimension: dim })).buckets, []);
    }
    assert.equal((await success("get_stats", { ...range, basis: "receipt" })).excludedCount, 0);
  });

  it("get_stats 支持按 accountId 筛选，非 type 维度不混入非收支桶，type 维度统一中文标签", async () => {
    await catalog();
    await success("create_bill", {
      type: "expense", accountId: "3000", categoryId: "1001", amount: "50", occurredAt: "2026-12-02T12:00:00+09:00",
    }, "stat-exp-3000");
    await success("create_bill", {
      type: "income", accountId: "3001", categoryId: "2000", amount: "1000", occurredAt: "2026-12-02T13:00:00+09:00",
    }, "stat-inc-3001");
    await success("create_transfer", {
      fromAccountId: "3000", toAccountId: "3001", fromAmount: "20", toAmount: "400", occurredAt: "2026-12-02T14:00:00+09:00",
    }, "stat-tr");
    // 注入一条未关联账户的退款（other）记录，验证非 type 维度均不会产生虚假桶
    service.mirror.upsertBills([{
      id: "1730000000000000097", bookId: "-1", type: 20, moneyCents: 1500, cateId: -1, assetId: -1,
      time: Date.parse("2026-12-02T15:00:00+09:00") / 1000, remark: "退款测试", status: 1, raw: { type: 20, money: 15 },
    }]);

    const range = { from: "2026-12-02", to: "2026-12-02" };
    for (const dim of ["category", "asset", "day", "month"] as const) {
      const s = await success("get_stats", { ...range, dimension: dim });
      assert.equal(s.excludedCount, 2);
      assert.deepEqual(s.excludedByType, { transfer: 1, creditRepayment: 0, other: 1 });
      assert.equal(s.buckets.every((b: { kind: string }) => b.kind === "expense" || b.kind === "income"), true, dim);
    }

    const byType = await success("get_stats", { ...range, dimension: "type" });
    assert.deepEqual(
      byType.buckets.map((b: { key: string; label: string }) => `${b.key}:${b.label}`).sort(),
      ["expense:支出", "income:收入", "refund:退款", "transfer:普通转账"],
    );

    const card3000 = await success("get_stats", { ...range, accountId: "3000" });
    assert.equal(card3000.totalsByCurrency.CNY.expense, "50");
    assert.equal(card3000.totalsByCurrency.CNY.income, "0");
    assert.equal(card3000.excludedByType.transfer, 1);
    assert.equal(card3000.buckets.length, 1);

    const card3001 = await success("get_stats", { ...range, accountId: "3001" });
    assert.equal(card3001.totalsByCurrency.JPY.income, "1000");
    assert.equal(card3001.totalsByCurrency.CNY.excludedByType.transfer, 1);
    assert.equal(card3001.buckets.length, 1);
  });

  it("删除转账与信用还款保留两端账户摘要，脏转账 ID 不破坏列表输出校验", async () => {
    await catalog();
    const repayment = await success("create_transfer", {
      fromAccountId: "3000", toAccountId: "3001", fromAmount: "25.50", toAmount: "500", type: "credit_repayment",
    }, "del-repay-add");
    const sameCur = await success("create_transfer", {
      fromAccountId: "3001", toAccountId: account, fromAmount: "100",
    }, "del-same-add");

    const delRepay = await success("delete_bill", { billId: repayment.billId }, "del-repay");
    assert.equal(delRepay.bill.type, "credit_repayment");
    assert.equal(delRepay.bill.fromAccountId, "3000");
    assert.equal(delRepay.bill.fromAccount, "支付宝");
    assert.equal(delRepay.bill.toAccountId, "3001");
    assert.equal(delRepay.bill.toAccount, "招商银行");
    assert.equal(delRepay.bill.toAmount, "500");
    assert.equal(delRepay.bill.toCurrency, "JPY");

    const delSame = await success("delete_bill", { billId: sameCur.billId }, "del-same");
    assert.equal(delSame.bill.type, "transfer");
    assert.equal(delSame.bill.fromAccount, "招商银行");
    assert.equal(delSame.bill.toAccount, "SampleCard (0000)");
    assert.equal(delSame.bill.toAmount, undefined);
    assert.doesNotMatch(delSame.summary, /undefined/);

    service.mirror.upsertBills([{
      id: "1730000000000000098", bookId: "-1", type: 2, moneyCents: 1000, cateId: -1, assetId: -1,
      time: 1796000000, remark: "脏数据转账", status: 1, raw: { fromid: "", targetid: -2 },
    }]);
    const dirty = (await success("list_bills", { types: ["transfer"], keyword: "脏数据转账" })).bills[0];
    assert.equal(dirty.fromAccountId, undefined);
    assert.equal(dirty.toAccountId, undefined);
  });

  it("五个写工具均支持参数兜底和双入口同键重放，缺键和冲突均零推送", async () => {
    await catalog();
    const manual = { type: "expense", accountId: account, categoryId: "777", amount: "816" };
    const tools = (await client.listTools()).tools;
    async function check(name: string, args: Record<string, unknown>) {
      const schema = tools.find(tool => tool.name === "qianji_" + name)!.inputSchema;
      assert.ok(schema.properties?.requestId);
      assert.ok(!schema.required?.includes("requestId"), name);
      const operation = "fixture." + name;
      const before = port.rawBillSyncCalls.length;
      await rejected(name, args, undefined, /requestId/);
      await rejected(name, { ...args, requestId: operation }, "different", /不一致/);
      assert.equal(port.rawBillSyncCalls.length, before);
      assert.equal(service.mirror.getWriteLog(operation), undefined);
      assert.equal(service.mirror.receiptSource(operation), undefined);
      const applied = await success(name, { ...args, requestId: operation });
      assert.equal(applied.status, "applied");
      assert.equal(applied.requestId, operation);
      const replay = await success(name, { ...args, requestId: operation }, operation);
      assert.equal(replay.replayed, true);
      assert.equal(replay.billId, applied.billId);
      assert.equal(port.rawBillSyncCalls.length, before + 1);
      return applied.billId as string;
    }
    const billId = await check("record_receipt", source);
    await check("create_bill", manual);
    await check("create_transfer", { fromAccountId: "3001", toAccountId: account, fromAmount: "100" });
    await check("update_bill", { billId, changes: { remark: "已核对" } });
    await check("delete_bill", { billId });
  });

  it("任一入口携带非法键时拒绝写入，不用另一入口掩盖错误", async () => {
    await catalog();
    const cross = { ...source, accountId: "3000" };
    await rejected("record_receipt", { ...cross, requestId: "bad key" }, requestId);
    await rejected("record_receipt", { ...cross, requestId }, "bad key");
    assert.deepEqual((await success("list_writes")).writes, []);
    assert.equal(port.rawBillSyncCalls.length, 0);
  });

  it("参数兜底时上游已记账但确认超时，同键重试和跨入口对账只产生一笔", async (t) => {
    await catalog();
    const send = port.billSync.bind(port);
    t.mock.method(port, "billSync", async (params: Parameters<typeof send>[0]) => {
      await send(params);
      throw new Error("fixture timeout after upstream commit");
    });
    const args = { ...source, requestId };
    const first = await success("record_receipt", args);
    assert.equal(first.status, "unknown");
    assert.equal(first.requestId, requestId);
    assert.equal((await success("record_receipt", args)).status, "unknown");
    const confirmed = await success("get_write", { requestId });
    assert.equal(confirmed.status, "applied");
    assert.equal(confirmed.billId, first.billId);
    const replay = await success("record_receipt", source, requestId);
    assert.equal(replay.replayed, true);
    assert.equal(replay.billId, first.billId);
    assert.equal(port.serverBills.size, 1);
    assert.equal(port.rawBillSyncCalls.length, 1);
  });

  it("未知状态给出可调用的对账参数，重试不再推送", async () => {
    await catalog();
    port.billSyncError = new Error("fixture timeout");
    const r = await success("record_receipt", source, requestId);
    assert.equal(r.status, "unknown");
    assert.deepEqual(r.nextCall, { name: "qianji_get_write", arguments: { requestId } });
    assert.equal((await success("get_write", r.nextCall.arguments)).status, "unknown");
    assert.equal((await success("record_receipt", source, requestId)).status, "unknown");
    assert.equal(port.rawBillSyncCalls.length, 1);
  });
  it("可发现目录直接提供写入 ID；同 ID 的跨账本分类保留各自路径", async () => {
    await catalog();
    service.mirror.upsertCategories([{ id: 777, bookId: "880001", type: 0, name: "外食", parentId: null }]);
    const c = (await success("search_categories", { query: "午饭", type: "expense", bookId: "-1" })).categories[0];
    const a = (await success("search_accounts", { query: "SampleCard" })).accounts[0];
    assert.equal(c.path, "午饭");
    assert.equal(a.currency, "JPY");
    assert.equal(typeof c.categoryId, "string");
    assert.deepEqual((await success("search_categories", { query: "午饭", bookId: "880001" })).categories, []);
    assert.equal((await success("list_books")).defaultBookId, "-1");
    await success("record_receipt", { ...source, categoryId: c.categoryId, accountId: a.accountId }, requestId);
    const listed = (await success("list_bills", { currency: "JPY", limit: 1 })).bills;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].categoryId, c.categoryId);
    await rejected("list_bills", { categoryId: "999999" }, undefined, /分类/);
    await rejected("list_bills", { from: "2026-12-02", month: "2026-12" }, undefined, /互斥/);
    const stats = await success("get_stats", { from: "2025-01-01", to: "2026-12-31", includeBaseEstimate: true });
    assert.equal(stats.totalsByCurrency.JPY.expense, "816");
    assert.equal(stats.totalsByCurrency.CNY.expense, "114.3");
    assert.equal(stats.incomeCents, undefined);
    assert.equal(stats.baseEstimate.currency, "JPY");
    assert.ok(stats.baseEstimate.quoteTimes.JPY);
  });
  it("旧台账回执仍可查询，无法验证参数的写入拒绝重放", async () => {
    const db = new DatabaseSync(service.mirror.path);
    try {
      db.prepare("INSERT INTO write_log(request_id,kind,bill_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(requestId, "add_bill", "1730000000000000099", "applied", 1762000000, 1762000000);
    } finally { db.close(); }
    assert.equal((await success("get_write", { requestId })).billId, "1730000000000000099");
    await rejected("create_bill", { type: "expense", accountId: account, categoryId: "777", amount: "816" }, requestId, /历史回执/);
    assert.equal(port.rawBillSyncCalls.length, 0);
  });
  it("东京月初默认按账务时区汇总，币种筛选在分页前生效", async t => {
    const old = process.env.QIANJI_TZ;
    try {
      process.env.QIANJI_TZ = "Asia/Tokyo";
      t.mock.method(Date, "now", () => Date.parse("2026-11-30T15:30:00Z"));
      await catalog();
      await success("create_bill", { type: "expense", accountId: account, categoryId: "777", amount: "42" }, requestId);
      for (const [dimension, label] of [["day", "2026-12-01"], ["month", "2026-12"]]) {
        const r = await success("get_stats", { dimension });
        assert.equal(r.count, 1);
        assert.equal(r.buckets[0].key, label);
      }
      const r = await success("list_bills", { currency: "JPY", limit: 1 });
      assert.equal(r.bills[0].amount, "42");
      assert.equal(r.nextCursor, undefined);
    } finally { if (old === undefined) delete process.env.QIANJI_TZ; else process.env.QIANJI_TZ = old; }
  });
  it("宿主从原消息和小票序号派生稳定键，重连后的并发结算只推一次", async () => {
    await catalog();
    const event = {
      conversationId: "chat-fixture",
      messageId: "9007199254740993123",
      ordinal: 1,
      tool: "record_receipt" as const
    };
    const stable = writeMetadata(event)["qianji/requestId"];
    assert.equal(stable, writeMetadata({ ...event })["qianji/requestId"]);
    assert.notEqual(stable, writeMetadata({ ...event, ordinal: 2 })["qianji/requestId"]);
    const response = await client.callTool(messageWriteCall(event, { ...source, accountId: "3000" }));
    assert.notEqual(response.isError, true, textOf(response));
    const draft = JSON.parse(JSON.stringify(response.structuredContent));
    await client.close();
    await server.close();
    service.dispose();

    const mirror = new Mirror(join(dir, "mcp.db"));
    const cfg = testConfig(mirror.path);
    service = new QianjiService(cfg, port, mirror);
    const writer = new QianjiWriteService(cfg, port, mirror, service);
    server = createServer({ service, writeService: writer, mirror, toolProfile: "daily" });
    client = new Client({ name: "offline-host", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(right), client.connect(left)]);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 13);
    assert.ok(tools.some(t => t.name === "qianji_status"));
    assert.ok(!tools.some(t => t.name === "qianji_sync"));
    const prior = await success("get_write", { requestId: stable });
    assert.deepEqual(prior.originalReceipt, draft.originalReceipt);
    const pay = { ...prior.originalReceipt, chargedAmount: "39.12" };
    const [first, second] = await Promise.all([success("record_receipt", pay, stable), success("record_receipt", pay, stable)]);
    assert.equal(first.billId, second.billId);
    assert.equal(port.rawBillSyncCalls.length, 1);
    assert.equal((await success("get_write", { requestId: stable })).status, "applied");
  });

  it("未知汇率和不支持的币种不会当作足额本位币合计", async () => {
    await catalog();
    await success("record_receipt", { ...source, accountId: "3000", chargedAmount: "39.12" }, requestId);
    port.currencyList = async () => [];
    const stats = await success("get_stats", { month: "2026-12", includeBaseEstimate: true });
    assert.equal(stats.totalsByCurrency.CNY.expense, "39.12");
    assert.equal(stats.baseEstimate.unavailableCount, 1);
    service.mirror.upsertAssets([{ id: 404, name: "其他币种", bookId: "-1", raw: { currency: "KWD" } }]);
    await rejected("record_receipt", { ...source, accountId: "404" }, "other", /JPY 和 CNY/);
    await rejected("create_bill", { type: "expense", accountId: "404", categoryId: "777", amount: "1" }, "other", /JPY 和 CNY/);
    assert.equal(port.rawBillSyncCalls.length, 1);
  });

  it("探测区分登录；同步截断给出下一步，完整同步后可离线查询状态", async () => {
    const probe = await success("probe", { mode: "protocol" });
    assert.equal(probe.protocolReachable, true);
    assert.equal(probe.loginStatus, "unchecked");
    const short = await success("sync", { mode: "full", maxPages: 1 });
    assert.equal(short.complete, false);
    assert.equal(short.nextAction, "increase_max_pages_and_sync");
    const full = await success("sync", { mode: "full" });
    assert.equal(full.pages, 2);
    assert.equal(full.billsSeen, 3);
    assert.equal(full.billsDeleted, 1);
    const status = await success("status");
    assert.equal(status.mirror.bills, 2);
    assert.equal(status.mirror.initialSyncComplete, true);
  });
});
