/**
 * 写路径测试：报文形状、跨币种折算、幂等、unknown 不重发、删除。
 *
 * 全部离线跑（FixturePort），不碰真实账号。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Config } from "../src/config.js";
import { QianjiError } from "../src/core/errors.js";
import { CLIENT_PROFILES } from "../src/core/protocol.js";
import { HttpQianjiPort } from "../src/ports/http-adapter.js";
import { Mirror } from "../src/mirror.js";
import { QianjiService } from "../src/services/qianji-service.js";
import { QianjiWriteService } from "../src/services/write-service.js";
import { buildChangePayload, buildDeletePayload, nextBillId } from "../src/write/payload.js";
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
    profile: CLIENT_PROFILES["fltwin"] ?? CLIENT_PROFILES["4.3.7"]!,
  };
}

describe("写路径（M1）", () => {
  let dir: string;
  let mirror: Mirror;
  let port: FixturePort;
  let write: QianjiWriteService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "qianji-write-"));
    const dbPath = join(dir, "write.db");
    const cfg = testConfig(dbPath);
    mirror = new Mirror(dbPath);
    port = new FixturePort(fixtureDir());
    const read = new QianjiService(cfg, port, mirror);
    write = new QianjiWriteService(cfg, port, mirror, read);
    await read.sync();
  });

  afterEach(() => {
    mirror.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("新增 JPY 支出：同币种不写 extra.curr，回读核对", async () => {
    const receipt = await write.addBill({
      type: "expense",
      amount: 1200,
      account: "招商银行",
      category: "午餐",
      remark: "MCP-M1-TEST",
      time: 1_791_000_000,
    });
    assert.equal(receipt.status, "applied");
    assert.match(receipt.billId, /^\d{19}$/);
    assert.equal(port.billSyncCalls.length, 1);

    const held = port.billSyncCalls[0]!.bills![0]!;
    assert.equal(held["id"], receipt.billId);
    assert.equal(held["type"], 0);
    assert.equal(held["money"], 1200);
    assert.equal(held["cateid"], 1001);
    assert.equal(held["assetid"], 3001);
    assert.equal(held["bookid"], -1);
    assert.equal(held["status"], 2);
    assert.equal(held["userid"], "10000001");
    assert.equal(held["time"], 1_791_000_000);
    const extra = held["extra"] as Record<string, unknown>;
    assert.equal(extra["curr"], undefined, "同币种账单不该有 extra.curr");

    // 回读：镜像里能看到这条，且 verified 通过
    assert.equal(receipt.verified?.found, true);
    assert.deepEqual(receipt.verified?.mismatches, []);
    assert.equal(mirror.getBill(receipt.billId)?.moneyCents, 120000);
  });

  it("新增 CNY 支出（本位币 JPY）：自动折算 extra.curr", async () => {
    const amount = 12.35;
    const receipt = await write.addBill({
      type: "expense",
      amount,
      account: "支付宝",
      category: "午餐",
      time: 1_791_000_000,
    });
    assert.equal(receipt.status, "applied");
    const held = port.billSyncCalls[0]!.bills![0]!;
    assert.equal(held["money"], 12.35);
    assert.equal(held["assetid"], 3000);
    const curr = (held["extra"] as Record<string, unknown>)["curr"] as Record<string, unknown>;
    assert.equal(curr["ss"], "CNY");
    assert.equal(curr["sv"], 12.35);
    assert.equal(curr["bs"], "JPY");
    assert.equal(curr["ts"], "JPY");
    // 本位币 JPY 没有小数位：我们按用户要求「按币种最小单位取整」，所以 bv 是整数
    // （官方客户端会存 2 位小数）。
    const expectedBv = Math.round((amount * 1) / 0.042165);
    assert.equal(curr["bv"], expectedBv);
    assert.equal(curr["tv"], expectedBv);
  });

  it("JPY 金额须是整数（不接受 0.4 这类小数）", async () => {
    await assert.rejects(
      () =>
        write.addBill({
          type: "expense",
          amount: 0.4,
          account: "招商银行",
          category: "午餐",
        }),
      (e: unknown) => e instanceof QianjiError && e.kind === "invalid",
    );
    await assert.rejects(write.addBill({ type: "expense", amount: 1.4, account: "招商银行", category: "午餐" }), /精度/);
    assert.equal(port.rawBillSyncCalls.length, 0);
  });

  it("转账：type=2，assetid=-1，跨币种 extra.curr 的 bs 是转出币种", async () => {
    const receipt = await write.addTransfer({
      amount: 100, targetAmount: 2372,
      fromAccount: "支付宝",
      toAccount: "招商银行",
      time: 1_791_000_000,
    });
    assert.equal(receipt.status, "applied");
    const held = port.billSyncCalls[0]!.bills![0]!;
    assert.equal(held["type"], 2);
    assert.equal(held["money"], 100);
    assert.equal(held["assetid"], -1);
    assert.equal(held["fromid"], 3000);
    assert.equal(held["targetid"], 3001);
    assert.equal(held["cateid"], -1);
    const curr = (held["extra"] as Record<string, unknown>)["curr"] as Record<string, unknown>;
    assert.equal(curr["ss"], "CNY");
    assert.equal(curr["sv"], 100);
    // 抓包证实：转账的 bs/bv 用转出币种本身，不是本位币。
    assert.equal(curr["bs"], "CNY");
    assert.equal(curr["bv"], 100);
    assert.equal(curr["ts"], "JPY");
    assert.equal(curr["tv"], 2372);
  });

  it("转入信用账户的还款走账单 type=3", async () => {
    await write.addTransfer({
      amount: 500, targetAmount: 11858,
      fromAccount: "支付宝",
      toAccount: "招商银行",
      type: "credit_repayment",
    });
    assert.equal(port.billSyncCalls[0]!.bills![0]!["type"], 3);
  });

  it("删除：走 dellist，且镜像里被软删", async () => {
    const added = await write.addBill({
      type: "expense",
      amount: 300,
      account: "招商银行",
      category: "晚餐",
    });
    const receipt = await write.deleteBill({ billId: added.billId });
    assert.equal(receipt.status, "applied");
    assert.deepEqual(port.billSyncCalls.at(-1)?.delIds, [added.billId]);
    assert.equal(mirror.getBill(added.billId)?.status, 0);
  });

  it("同一 requestId 重放不会重复推送", async () => {
    const first = await write.addBill({
      type: "expense",
      amount: 500,
      account: "招商银行",
      category: "午餐",
      requestId: "req-fixed-1",
    });
    const second = await write.addBill({
      type: "expense",
      amount: 500,
      account: "招商银行",
      category: "午餐",
      requestId: "req-fixed-1",
    });
    assert.equal(first.status, "applied");
    assert.equal(second.status, "already_applied");
    assert.equal(second.billId, first.billId);
    assert.equal(port.billSyncCalls.length, 1, "重放不应该再发请求");
  });

  it("超时记 unknown：不自动重发，getReceipt 只查不重发", async () => {
    port.billSyncError = new QianjiError({ kind: "timeout", message: "请求超时（1000ms）：bill/syncall" });
    const receipt = await write.addBill({
      type: "expense",
      amount: 800,
      account: "招商银行",
      category: "午餐",
      requestId: "req-unknown-1",
    });
    assert.equal(receipt.status, "unknown");
    assert.match(receipt.message ?? "", /不要换 requestId 重发/);
    assert.equal(port.rawBillSyncCalls.length, 1);

    // 再查：只做增量对账，不再发写请求
    const again = await write.getReceipt("req-unknown-1");
    assert.equal(again.status, "unknown");
    assert.equal(port.rawBillSyncCalls.length, 1);
  });

  it("unknown 期间账单其实已落库时，对账会补记成 applied", async () => {
    port.billSyncError = new QianjiError({ kind: "timeout", message: "请求超时（1000ms）：bill/syncall" });
    await write.addBill({
      type: "expense",
      amount: 900,
      account: "招商银行",
      category: "午餐",
      requestId: "req-lost-ack",
    });
    port.billSyncError = undefined;
    // 模拟「请求到了服务端，只是响应丢了」：服务端已经有这条账单。
    const log = mirror.getWriteLog("req-lost-ack")!;
    const sent = port.rawBillSyncCalls[0]!.bills![0]!;
    port.serverBills.set(log.billId, { ...sent, id: log.billId, status: 1 });
    const receipt = await write.getReceipt("req-lost-ack");
    assert.equal(receipt.status, "applied");
    assert.match(receipt.message ?? "", /对账确认已落库/);
  });

  it("修改账单：同 id 重推，保留 createtime", async () => {
    const added = await write.addBill({
      type: "expense",
      amount: 1000,
      account: "招商银行",
      category: "午餐",
      time: 1_791_000_000,
    });
    const updated = await write.updateBill({
      billId: added.billId,
      amount: 2000,
      remark: "改过了",
    });
    assert.equal(updated.status, "applied");
    const addedPayload = port.billSyncCalls[0]!.bills![0]!;
    const held = port.billSyncCalls.at(-1)!.bills![0]!;
    assert.equal(held["id"], added.billId);
    assert.equal(held["money"], 2000);
    // createtime 是「这条记录第一次被创建的时间」，编辑时必须沿用，不能改成 now。
    assert.equal(held["createtime"], addedPayload["createtime"]);
    assert.equal(held["time"], 1_791_000_000, "记账时间保持不变");
    assert.ok(Number(held["updatetime"]) >= Number(held["createtime"]));
    assert.match(port.rawBillSyncCalls.at(-1)!.bills![0]!["id"] as string, /^@@big:\d{19}@@$/);
    assert.equal(mirror.getBill(added.billId)?.moneyCents, 200000);
  });

  const expense = { type: "expense" as const, amount: 9, account: "3001", category: "午餐" };

  it("新增与转账遵循配置的 19 位账本 ID，显式指定账本优先", async () => {
    const id = "9007199254740993123";
    const cfg = { ...testConfig(mirror.path), defaultBookId: id };
    mirror.upsertBooks([{ id, name: "旅行", currency: "" }]);
    mirror.upsertCategories([{ id: 5432, name: expense.category, bookId: id, type: 0, parentId: null }]);
    const writer = new QianjiWriteService(cfg, port, mirror, new QianjiService(cfg, port, mirror));
    await writer.addBill(expense);
    await writer.addTransfer({ amount: 10, targetAmount: 237, fromAccount: "3000", toAccount: "3001" });
    await writer.addBill({ ...expense, bookId: "-1" });
    assert.deepEqual(port.billSyncCalls.map((call) => call.bills![0]!.bookid), [id, id, -1]);
  });

  it("两个独立数据库连接并发新增只推送一次", async () => {
    const other = new Mirror(mirror.path);
    try {
      const cfg = testConfig(mirror.path);
      const writer = new QianjiWriteService(cfg, port, other, new QianjiService(cfg, port, other));
      const input = { ...expense, requestId: "same-request" };
      const receipts = await Promise.all([write.addBill(input), writer.addBill(input)]);
      assert.equal(port.rawBillSyncCalls.length, 1);
      assert.equal(receipts[0].billId, receipts[1].billId);
      assert.equal((await writer.getReceipt(input.requestId)).status, "applied");
    } finally {
      other.close();
    }
  });

  it("只改备注保留图片、标签、报销信息和历史汇率；改金额只更新折算", async () => {
    const { billId } = await write.addBill({ ...expense, account: "3000" });
    const raw = port.serverBills.get(billId)!;
    const extra = raw.extra as Record<string, unknown>;
    Object.assign(extra, { tags: ["午餐"], baoxiaoed: 1, curr: { ss: "CNY", sv: 9, bs: "JPY", bv: 100, ts: "JPY", tv: 100 } });
    raw.images = ["receipt.jpg"];
    await new QianjiService(testConfig(mirror.path), port, mirror).sync();
    await write.updateBill({ billId, remark: "改备注" });
    const edited = port.serverBills.get(billId)!;
    assert.deepEqual(edited.images, raw.images);
    assert.deepEqual(edited.extra, extra);
    await write.updateBill({ billId, amount: 20 });
    const changed = port.serverBills.get(billId)!.extra as typeof extra;
    assert.deepEqual(changed.tags, extra.tags);
    assert.equal(changed.baoxiaoed, 1);
    assert.notDeepEqual(changed.curr, extra.curr);
  });

  it("超时更新用持久化字段核对，超时删除需要上游删除记录", async () => {
    const { billId } = await write.addBill(expense);
    port.billSyncError = new QianjiError({ kind: "timeout", message: "fixture" });
    await write.updateBill({ billId, remark: "新备注", requestId: "update" });
    const reopened = new Mirror(mirror.path);
    try {
      const cfg = testConfig(mirror.path);
      const writer = new QianjiWriteService(cfg, port, reopened, new QianjiService(cfg, port, reopened));
      assert.equal((await writer.getReceipt("update")).status, "unknown");
      port.serverBills.get(billId)!.remark = "新备注";
      assert.equal((await writer.getReceipt("update")).status, "applied");
      const missing = billId;
      port.serverBills.delete(missing);
      await writer.deleteBill({ billId: missing, requestId: "delete" });
      reopened.markDeleted([missing]);
      assert.equal((await writer.getReceipt("delete")).status, "unknown");
      port.serverDeleted.add(missing);
      assert.equal((await writer.getReceipt("delete")).status, "applied");
    } finally {
      reopened.close();
    }
  });

  it("写后回读即使看见较新水位也不能推进整库同步", async () => {
    const previous = mirror.getWatermark("-1");
    const pull = port.syncPull.bind(port);
    port.syncPull = async (input) => ({
      ...await pull(input), hasMore: true, serverLastTimes: { "-1": previous + 100 },
    });
    const receipt = await write.addBill(expense);
    assert.equal(receipt.verified?.found, true);
    assert.equal(mirror.getWatermark("-1"), previous);
  });

  it("HTTP 200 的损坏 JSON 不允许重发写请求", async (t) => {
    const cfg = testConfig(mirror.path);
    let writes = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.endsWith("/account/login")) {
        return Response.json({ ec: 200, data: { token: "fixture", user: { id: 42 } } });
      }
      assert.equal(url, "https://fixture.invalid/bill/syncall");
      writes++;
      return new Response('{"ec":200,');
    });
    const http = new HttpQianjiPort(cfg);
    const writer = new QianjiWriteService(cfg, http, mirror, new QianjiService(cfg, port, mirror));
    const input = { billId: mirror.listBills({ limit: 1 }).rows[0]!.id, requestId: "broken-json" };
    assert.equal((await writer.deleteBill(input)).status, "unknown");
    assert.equal((await writer.deleteBill(input)).status, "unknown");
    assert.equal(writes, 1);
    http.dispose();
  });

  it("上游明确拒绝后，并发重试仍只产生一次新的推送", async () => {
    const send = port.billSync.bind(port);
    port.billSync = async () => ({ newIds: [], updateIds: [], delIds: [], hasFailed: true, changeTotal: 0, raw: {} });
    const input = { ...expense, requestId: "rejected" };
    assert.equal((await write.addBill(input)).status, "failed");
    port.billSync = send;
    await Promise.all([write.addBill(input), write.addBill(input)]);
    assert.equal(port.rawBillSyncCalls.length, 1);
    assert.equal(mirror.getWriteLog(input.requestId)?.attempts, 2);
    assert.equal((await write.getReceipt(input.requestId)).status, "applied");
  });

  it("损坏或不含目标 ID 的确认回包保留 unknown，重试不会再次推送", async () => {
    port.billSyncError = new QianjiError({ kind: "contract", message: "截断的 JSON" });
    const input = { ...expense, requestId: "bad-response" };
    assert.equal((await write.addBill(input)).status, "unknown");
    assert.equal((await write.addBill(input)).status, "unknown");
    assert.equal(port.rawBillSyncCalls.length, 1);
    port.billSync = async () => ({ newIds: [], updateIds: [], delIds: [], hasFailed: false, changeTotal: 0, raw: {} });
    assert.equal((await write.addBill({ ...expense, requestId: "missing-id" })).status, "unknown");
  });

  it("未知分类/账户给出明确错误", async () => {
    await assert.rejects(
      () =>
        write.addBill({
          type: "expense",
          amount: 100,
          account: "招商银行",
          category: "不存在的分类",
        }),
      (e: unknown) => e instanceof QianjiError && e.kind === "not_found",
    );
    await assert.rejects(
      () =>
        write.addBill({
          type: "expense",
          amount: 100,
          account: "不存在的账户",
          category: "午餐",
        }),
      (e: unknown) => e instanceof QianjiError && e.kind === "not_found",
    );
  });

  it("报文是两层字符串化 + 19 位 id 不带引号", () => {
    const object = {
      id: "@@big:1730000000000000403@@",
      bookid: -1,
      money: 3,
    };
    const change = buildChangePayload([object]);
    assert.equal(typeof change["v"], "string");
    const outer = JSON.parse(change["v"]!) as { bills: { changelist: string } };
    assert.equal(typeof outer.bills.changelist, "string", "changelist 必须是字符串");
    const inner = outer.bills.changelist;
    assert.match(inner, /"id":1730000000000000403/, "id 必须是裸数字");
    assert.doesNotMatch(inner, /"id":"@@big/);

    const del = buildDeletePayload(["1730000000000000403"]);
    const delOuter = JSON.parse(del["v"]!) as { bills: { dellist: unknown } };
    assert.equal(typeof delOuter.bills.dellist, "object");
    assert.match(del["v"]!, /"dellist":\[1730000000000000403\]/);
  });

  it("账单 id 单调递增且是 19 位", () => {
    const a = nextBillId(undefined, 1_793_000_000_000);
    const b = nextBillId(a, 1_793_000_000_000);
    assert.match(a, /^\d{19}$/);
    assert.equal(BigInt(b), BigInt(a) + 1n);
    const later = nextBillId(b, 1_793_000_001_000);
    assert.equal(later, "1793000001000000000");
  });
});
