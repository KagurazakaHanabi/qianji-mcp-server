import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Bill } from "../src/core/types.js";
import { Mirror } from "../src/mirror.js";

// 所有用例都包在一个 describe 里：多个测试文件会被 run-tests 载入同一进程，
// 顶层 beforeEach 会互相污染。
describe("Mirror", () => {
  let dir: string;
  let mirror: Mirror;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qianji-mirror-"));
    mirror = new Mirror(join(dir, "test.db"));
  });

  afterEach(() => {
    mirror.close();
    rmSync(dir, { recursive: true, force: true });
  });

function bill(idSuffix: string, time: number, moneyCents: number, type = 0, cateId = 1001): Bill {
  return {
    id: `17300000000000000${idSuffix}`,
    bookId: "-1",
    type,
    moneyCents,
    cateId,
    assetId: 3000,
    time,
    remark: `t${idSuffix}`,
    status: 1,
  };
}

  it("超安全整数范围的账本 id 能存能读（回归：node:sqlite 读超范围整数会抛错）", () => {
    mirror.upsertBooks([{ id: "9007199254740993123", name: "示例账本", currency: "" }]);
    const books = mirror.listBooks();
    assert.equal(books.length, 1);
    assert.equal(books[0]?.id, "9007199254740993123");
    mirror.upsertBills([{ ...bill("01", 1000, 100), bookId: "9007199254740993123" }]);
    const page = mirror.listBills({ bookId: "9007199254740993123", limit: 10 });
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0]?.bookId, "9007199254740993123");
  });

  it("已有数据但没有账号绑定的镜像拒绝认领", () => {
    mirror.upsertBills([bill("01", 1000, 100)]);
    assert.throws(() => mirror.bindAccount("a@example.invalid"), /缺少账号归属/);
    assert.equal(mirror.getMeta("account"), undefined);
    assert.equal(mirror.billSummary().count, 1);
  });

  describe("账单仓储", () => {
  it("upsert 幂等：同 id 覆盖而不是插两条", () => {
    mirror.upsertBills([bill("01", 1761900000, 2550)]);
    mirror.upsertBills([bill("01", 1761900000, 3000)]);
    const page = mirror.listBills({ limit: 10 });
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0]!.moneyCents, 3000);
  });

  it("19 位 id 以字符串返回，精度不丢", () => {
    mirror.upsertBills([bill("01", 1761900000, 2550)]);
    assert.equal(mirror.listBills({ limit: 10 }).rows[0]!.id, "1730000000000000001");
  });

  it("时间倒序 + 键集分页不重不漏", () => {
    mirror.upsertBills([
      bill("01", 1761900000, 100),
      bill("02", 1761900001, 200),
      bill("03", 1761900002, 300),
      bill("04", 1761900003, 400),
    ]);
    const first = mirror.listBills({ limit: 2 });
    assert.deepEqual(
      first.rows.map((b) => b.id.slice(-2)),
      ["04", "03"],
    );
    assert.notEqual(first.nextCursor, undefined);

    const second = mirror.listBills({ limit: 2, cursor: first.nextCursor! });
    assert.deepEqual(
      second.rows.map((b) => b.id.slice(-2)),
      ["02", "01"],
    );
    assert.equal(second.nextCursor, undefined);
  });

  it("markDeleted 是软删：查不到但仍留在库里", () => {
    mirror.upsertBills([bill("01", 1761900000, 100), bill("02", 1761900001, 200)]);
    assert.equal(mirror.markDeleted(["1730000000000000002"]), 1);
    const page = mirror.listBills({ limit: 10 });
    assert.equal(page.rows.length, 1);
    assert.equal(mirror.billSummary().count, 1);
  });

  it("已软删的账单再次出现在同步流里会被重置为正常（状态能回滚）", () => {
    mirror.upsertBills([bill("01", 1761900000, 100)]);
    mirror.markDeleted(["1730000000000000001"]);
    mirror.upsertBills([bill("01", 1761900000, 100)]);
    assert.equal(mirror.listBills({ limit: 10 }).rows.length, 1);
  });

  it("按时间段 / 类型 / 关键词过滤", () => {
    mirror.upsertBills([
      { ...bill("01", 1761900000, 100), remark: "地铁" },
      { ...bill("02", 1761900001, 200), type: 1, remark: "工资" },
      { ...bill("03", 1761900002, 300), remark: "打车" },
    ]);
    assert.deepEqual(
      mirror.listBills({ limit: 10, types: [1] }).rows.map((b) => b.type),
      [1],
    );
    assert.deepEqual(
      mirror.listBills({ limit: 10, keyword: "车" }).rows.map((b) => b.remark),
      ["打车"],
    );
    assert.deepEqual(
      mirror.listBills({ limit: 10, keyword: "地" }).rows.map((b) => b.remark),
      ["地铁"],
    );
    assert.equal(mirror.listBills({ limit: 10, fromTime: 1761900001 }).rows.length, 2);
  });
});

describe("Mirror 统计聚合", () => {
  it("按分类聚合，并区分收支", () => {
    mirror.upsertCategories([
      { id: 1001, bookId: "-1", name: "午餐", parentId: 1000, type: 0 },
      { id: 2000, bookId: "-1", name: "工资", parentId: null, type: 1 },
    ]);
    mirror.upsertBills([
      bill("01", 1761900000, 2550, 0, 1001),
      bill("02", 1761900100, 1450, 0, 1001),
      bill("03", 1761900200, 1_200_000, 1, 2000),
    ]);
    const stat = mirror.aggregate("category", {});
    assert.equal(stat.expenseCents, 4000);
    assert.equal(stat.incomeCents, 1_200_000);
    assert.equal(stat.count, 3);
    const lunch = stat.buckets.find((b) => b.key === "1001")!;
    assert.equal(lunch.label, "午餐");
    assert.equal(lunch.totalCents, 4000);
    assert.equal(lunch.count, 2);
  });

  it("转账/退款等不进收支合计，但计入 excludedCount，且仅在 type 维度出桶", () => {
    mirror.upsertBills([bill("01", 1761900000, 5000, 0), bill("02", 1761900001, 8000, 2), bill("03", 1761900002, 300, 20)]);
    const stat = mirror.aggregate("type", {});
    assert.equal(stat.expenseCents, 5000);
    assert.equal(stat.excludedCount, 2);
    assert.deepEqual(stat.excludedByType, { transfer: 1, creditRepayment: 0, other: 1 });
    assert.equal(stat.buckets.length, 3);
    for (const dim of ["category", "asset", "day", "month"] as const) {
      const s = mirror.aggregate(dim, {});
      assert.equal(s.excludedCount, 2);
      assert.equal(s.buckets.length, 1);
      assert.equal(s.buckets[0]?.kind, "expense");
    }
  });

  it("时间范围过滤生效", () => {
    mirror.upsertBills([bill("01", 1000, 100), bill("02", 2000, 200)]);
    assert.equal(mirror.aggregate("day", { fromTime: 1500 }).count, 1);
  });
});

describe("Mirror 多币种统计", () => {
  it("按币种分开合计，不做跨币种相加", () => {
    mirror.upsertAssets([
      { id: 3000, bookId: "-1", name: "人民币卡", raw: { id: 3000, currency: "CNY" } },
      { id: 3001, bookId: "-1", name: "日元卡", raw: { id: 3001, currency: "JPY" } },
    ]);
    mirror.upsertBills([
      { ...bill("01", 1000, 10000, 0), assetId: 3000 },
      { ...bill("02", 1100, 5000, 0), assetId: 3001 },
    ]);
    const all = mirror.aggregate("category", {});
    assert.equal(all.mixedCurrency, true);
    assert.deepEqual(Object.keys(all.totalsByCurrency).sort(), ["CNY", "JPY"]);
    assert.equal(all.totalsByCurrency["CNY"]?.expenseCents, 10000);
    assert.equal(all.totalsByCurrency["JPY"]?.expenseCents, 5000);
    assert.equal(all.buckets.length, 2);

    const onlyJpy = mirror.aggregate("category", { currency: "JPY" });
    assert.equal(onlyJpy.mixedCurrency, false);
    assert.equal(onlyJpy.expenseCents, 5000);
    assert.equal(onlyJpy.buckets[0]?.currency, "JPY");
  });

  // 回归测试：转账/信用还款账单没有 assetid，
  // 但 fromid/targetid 指向账户，币种应取转出账户的原币，而不是记成「未标注」。
  it("转账没有 assetid 时，用转出账户的币种", () => {
    mirror.upsertAssets([
      { id: 3000, bookId: "-1", name: "人民币卡", raw: { id: 3000, currency: "CNY" } },
      { id: 3001, bookId: "-1", name: "日元卡", raw: { id: 3001, currency: "JPY" } },
    ]);
    mirror.upsertBills([
      { ...bill("10", 1000, 519050, 2), assetId: -1, raw: { type: 2, money: 5190.5, fromid: 3000, targetid: 3001 } },
      {
        ...bill("11", 1100, 5000000, 2),
        assetId: -1,
        raw: { type: 2, money: 50000, fromid: 3001, targetid: 3000, extra: { curr: { ss: "JPY", sv: 50000, bs: "JPY", bv: 50000, ts: "CNY", tv: 2400 } } },
      },
    ]);
    const rows = mirror.listBills({ limit: 10 }).rows;
    assert.deepEqual(rows.map((r) => r.currency).sort(), ["CNY", "JPY"]);
    const agg = mirror.aggregate("type", {});
    assert.deepEqual(Object.keys(agg.totalsByCurrency).sort(), ["CNY", "JPY"]);
    assert.equal(agg.totalsByCurrency["CNY"]?.excludedCount, 1);
    assert.equal(agg.totalsByCurrency["JPY"]?.excludedCount, 1);
  });
  it("历史还款沿用快照，缺名取目录，转出账户缺失时不误用转入币种", () => {
    const from = "9007199254740993123";
    mirror.upsertAssets([{ id: 3010, bookId: "-1", name: "新名称", type: 1, raw: { currency: "JPY" } }]);
    const row = { ...bill("12", 1100, 400000, 3), assetId: -1,
      raw: { fromid: from, targetid: 3010, fromact: "已删除账户", targetact: "原名称" } };
    mirror.upsertBills([row]);
    const old = mirror.getBill(row.id)!;
    assert.equal(old.fromAccountId, from);
    assert.equal(old.fromAccount, "已删除账户");
    assert.equal(old.toAccount, "原名称");
    assert.equal(old.currency, "未标注");
    assert.equal(old.toCurrency, "JPY");
    assert.equal(old.toAmount, undefined);
    assert.equal(mirror.listBills({ limit: 2, assetId: from }).rows.length, 1);
    mirror.upsertBills([{ ...row, raw: { ...row.raw, targetact: "" } }]);
    assert.equal(mirror.getBill(row.id)?.toAccount, "新名称");
  });

  it("空字符串币种与非法转账 ID 归一化为缺失而非透传脏值", () => {
    mirror.upsertAssets([{ id: 3011, bookId: "-1", name: "无币种账户", type: 1, raw: { currency: "" } }]);
    mirror.upsertBills([
      { ...bill("13", 1200, 1000, 0), assetId: 3011, raw: { money: 10, assetid: 3011 } },
      { ...bill("14", 1201, 2000, 2), assetId: -1, raw: { fromid: "", targetid: 3011, extra: { curr: { tv: "" } } } },
    ]);
    assert.equal(mirror.getBill("1730000000000000013")?.currency, "未标注");
    const dirtyTransfer = mirror.getBill("1730000000000000014")!;
    assert.equal(dirtyTransfer.fromAccountId, undefined);
    assert.equal(dirtyTransfer.toAccountId, "3011");
    assert.equal(dirtyTransfer.toCurrency, undefined);
    assert.equal(dirtyTransfer.toAmount, undefined);
  });
});

describe("Mirror 同步水位", () => {
  it("水位只前进不后退", () => {
    mirror.recordSync("-1", 1761900000, 1, 10);
    mirror.recordSync("-1", 1761800000, 1, 5);
    assert.equal(mirror.getWatermark("-1"), 1761900000);
  });

  it("累计页数与最近同步时间", () => {
    mirror.recordSync("-1", 1761900000, 2, 10);
    mirror.recordSync("-1", 1761900100, 1, 3);
    assert.equal(mirror.getWatermark("-1"), 1761900100);
    assert.equal(typeof mirror.lastSyncAt("-1"), "number");
  });
  });
});
