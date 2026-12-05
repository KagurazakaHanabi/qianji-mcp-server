import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  centsToString,
  normalizeBill,
  normalizeBooks,
  normalizeCategories,
  normalizeSyncPage,
  parseUpstreamJson,
  toCents,
} from "../src/normalize.js";

describe("parseUpstreamJson：大整数守卫", () => {
  it("19 位账单 id 必须变成字符串，不能被 JSON.parse 截断", () => {
    const body = parseUpstreamJson('{"id":1730000000000000001,"money":25.5}') as Record<string, unknown>;
    assert.equal(body["id"], "1730000000000000001");
    // 对照：原生 JSON.parse 会丢掉末尾精度，这正是我们要防的
    const naive = JSON.parse('{"id":1730000000000000001}') as { id: number };
    assert.equal(typeof naive.id, "number");
    assert.notEqual(String(naive.id), "1730000000000000001");
    assert.equal(body["money"], 25.5);
  });

  it("小整数仍然保持 number，不影响类型判断", () => {
    const body = parseUpstreamJson('{"id":123,"nested":{"x":1730000000000000001}}') as {
      id: number;
      nested: { x: string };
    };
    assert.equal(body.id, 123);
    assert.equal(body.nested.x, "1730000000000000001");
  });

  it("字符串里的数字不误伤", () => {
    const body = parseUpstreamJson('{"remark":"订单 1730000000000000001 元"}') as { remark: string };
    assert.equal(body.remark, "订单 1730000000000000001 元");
  });
});

describe("金额换算", () => {
  it("元 → 分 四舍五入到整数分", () => {
    assert.equal(toCents(25.5), 2550);
    assert.equal(toCents(0.01), 1);
    assert.equal(toCents(12000), 1_200_000);
    assert.equal(toCents(-18.99), -1899);
  });

  it("分 → 元 保留两位小数", () => {
    assert.equal(centsToString(2550), "25.50");
    assert.equal(centsToString(-1899), "-18.99");
    assert.equal(centsToString(1), "0.01");
  });
});

describe("normalizeBill", () => {
  it("金额转分、id 保字符串、时间保持 Unix 秒", () => {
    const bill = normalizeBill(
      {
        id: "1730000000000000001",
        bookid: -1,
        type: 0,
        money: 25.5,
        cateid: 1001,
        assetid: 3000,
        time: 1761900000,
        createtime: 1761900000,
        updatetime: 1761900000,
        remark: "午饭",
        status: 1,
      },
      "-1",
    );
    assert.equal(bill.id, "1730000000000000001");
    assert.equal(bill.moneyCents, 2550);
    assert.equal(bill.time, 1761900000);
    assert.equal(bill.cateId, 1001);
    assert.equal(bill.status, 1);
  });

  it("19 位账本 id 不会被转成 number", () => {
    const books = normalizeBooks({
      ec: 200,
      data: { list: [{ bookid: "9007199254740993123", name: "示例账本", type: 0 }] },
    });
    assert.equal(books[0]?.id, "9007199254740993123");
    assert.equal(typeof books[0]?.id, "string");
  });

  it("缺 money 直接抛契约错误（不能静默当 0 元）", () => {
    assert.throws(() => normalizeBill({ id: "1", time: 1 }, "-1"), /money/);
  });
});

describe("目录归一化", () => {
  it("账本 id 兼容 bookid / id 两种字段名", () => {
    const books = normalizeBooks({ data: { list: [{ bookid: -1, name: "默认" }, { id: 88, name: "旅行" }] } });
    assert.deepEqual(
      books.map((b) => b.id),
      ["-1", "88"],
    );
    // 上游确实不给 currency（真实账号已确认），默认空串表示「未标注」。
    assert.equal(books[0]!.currency, "");
  });

  it("分类的 sublist 被拍平，parentId 指向父级", () => {
    const cats = normalizeCategories(
      {
        data: {
          list: [
            { id: 1000, name: "三餐", type: 0, sublist: [{ id: 1001, name: "午餐", type: 0 }] },
            { id: 2000, name: "工资", type: 1 },
          ],
        },
      },
      "-1",
    );
    assert.equal(cats.length, 3);
    const lunch = cats.find((c) => c.id === 1001)!;
    assert.equal(lunch.parentId, 1000);
    assert.equal(lunch.type, 0);
    assert.equal(cats.find((c) => c.id === 2000)!.type, 1);
  });
});

describe("normalizeSyncPage", () => {
  // 注意：这里必须用原始 JSON 文本，先在 JS 里写 19 位数字会被提前截断。
  const page = parseUpstreamJson(
    `{
      "ec": 200,
      "data": {
        "bookid": -1,
        "changes": [
          { "id": 1730000000000000001, "type": 0, "money": 25.5, "cateid": 1001, "time": 1761900000, "status": 1, "remark": "午饭" },
          { "id": 1100, "name": "交通", "type": 0 }
        ],
        "deletes": [1730000000000000002],
        "hasmore": 1,
        "pageoffset": "1730000000000_abc",
        "pagesign": "sig_page_2",
        "lasttimes": { "-1": 1761903600 }
      }
    }`,
  );

  it("分页参数原样带回，交给服务端继续驱动", () => {
    const p = normalizeSyncPage(page, "-1");
    assert.equal(p.hasMore, true);
    assert.equal(p.nextPageSign, "sig_page_2");
    assert.equal(p.nextOffset, 0); // pageoffset 是非数字串 → 不误解析成数字
  });

  it("changes 里按「有没有 money/time」分流账单与分类", () => {
    const p = normalizeSyncPage(page, "-1");
    assert.equal(p.bills.length, 1);
    assert.equal(p.bills[0]!.id, "1730000000000000001");
    assert.deepEqual(
      p.categories.map((c) => c.id),
      [1100],
    );
    assert.equal(p.unknownChangeCount, 0);
  });

  it("跨账本同步的分类保留原账本和子分类路径", () => {
    const p = normalizeSyncPage({ data: { changes: [
      { id: 23, name: "饮食", bookid: "9007199254740993123", sublist: [{ id: 24, name: "午饭" }] },
    ] } }, "-1");
    assert.deepEqual(p.categories.map(c => [c.id, c.bookId, c.parentId]), [
      [23, "9007199254740993123", null], [24, "9007199254740993123", 23],
    ]);
  });

  it("deletes 里的数字 id 也转成字符串", () => {
    const p = normalizeSyncPage(page, "-1");
    assert.deepEqual(p.deletedBillIds, ["1730000000000000002"]);
  });

  it("lasttimes 用于推进水位", () => {
    const p = normalizeSyncPage(page, "-1");
    assert.deepEqual(p.serverLastTimes, { "-1": 1761903600 });
  });

  it("hasmore=0 时清空 pagesign，避免用过期游标重复拉取", () => {
    const p = normalizeSyncPage({ data: { changes: [], deletes: [], hasmore: 0, pagesign: "sig", pageoffset: 9 } }, "-1");
    assert.equal(p.hasMore, false);
    assert.equal(p.nextPageSign, "");
    assert.equal(p.nextOffset, 0);
  });
});
