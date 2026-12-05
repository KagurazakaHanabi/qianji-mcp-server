import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatInventory, moneyShape, summarizeCurrencies } from "../src/diagnostics.js";

function bill(
  id: string,
  bookId: string,
  money: number,
  extra: Record<string, unknown> = {},
  time = 1761900000,
): { bookId: string; raw: Record<string, unknown> } {
  return {
    bookId,
    raw: {
      id,
      bookid: bookId,
      type: 0,
      money,
      time,
      cateid: 1001,
      assetid: 3000,
      remark: "备注内容不该出现在诊断里",
      status: 1,
      extra,
    },
  };
}

const books = [
  { id: "-1", name: "日常账本", currency: "CNY", raw: { bookid: -1, name: "日常账本" } },
  { id: "880001", name: "旅行账本", currency: "USD", raw: { bookid: 880001, name: "旅行账本", currency: "USD" } },
];

const assets = [
  { id: 3000, name: "支付宝", raw: { id: 3000, name: "支付宝", currency: "CNY", money: 1234.56 } },
  { id: 3001, name: "Chase", raw: { id: 3001, name: "Chase", currency: "USD", money: 100 } },
  { id: 3002, name: "旧钱包", raw: { id: 3002, name: "旧钱包", money: 0 } },
];

describe("moneyShape", () => {
  it("只描述小数位，不暴露数值", () => {
    assert.equal(moneyShape(1200), "整数");
    assert.equal(moneyShape(25.5), "1 位小数");
    assert.equal(moneyShape(25.55), "2 位小数");
    assert.equal(moneyShape(1.234), "3 位小数");
    assert.equal(moneyShape("25.5"), "非数字");
    assert.equal(moneyShape(1e21), "科学计数法");
  });
});

describe("summarizeCurrencies", () => {
  const bills = [
    bill("1730000000000000001", "-1", 25.5, { curr: "CNY", tags: [] }),
    bill("1730000000000000002", "-1", 88.8, { curr: "CNY" }),
    bill("1730000000000000003", "880001", 1.234, { curr: "KWD" }),
    bill("1730000000000000004", "880001", 99.9, {}),
  ];

  it("分别统计账本/账户/账单的币种，并区分「自带币种」与「靠账本推断」", () => {
    const inv = summarizeCurrencies({ books, assets, bills });
    assert.equal(inv.taggedBills, 3);
    assert.equal(inv.untaggedBills, 1);
    assert.deepEqual(inv.bills, { CNY: 2, KWD: 1, USD: 1 });
    assert.equal(inv.books.find((b) => b.id === "880001")?.fromUpstream, true);
    assert.equal(inv.books.find((b) => b.id === "-1")?.currency, "CNY");
    assert.deepEqual(inv.assets, { CNY: 1, USD: 1, 未标注: 1 });
  });

  it("收集 extra 与账单顶层的键，但不收集值", () => {
    const inv = summarizeCurrencies({ books, assets, bills });
    assert.equal(inv.extraKeys["curr"], 3);
    assert.equal(inv.extraKeys["tags"], 1);
    assert.equal(inv.billKeys["money"], 4);
    assert.equal(JSON.stringify(inv.extraKeys).includes("CNY"), false);
  });

  it("非 CNY 样本按「自带币种」优先，默认脱敏", () => {
    const inv = summarizeCurrencies({ books, assets, bills });
    assert.equal(inv.samples.length, 2);
    assert.equal(inv.samples[0]?.currency, "KWD");
    assert.equal(inv.samples[0]?.currencySource, "extra");
    assert.equal(inv.samples[0]?.moneyShape, "3 位小数");
    assert.equal(inv.samples[0]?.idPrefix, "173000…");
    assert.equal(inv.samples[0]?.values, undefined);
    // 靠账本推断出来的那条排在后面，并标明来源
    assert.equal(inv.samples[1]?.currency, "USD");
    assert.equal(inv.samples[1]?.currencySource, "book");
  });

  it("dumpValues 打开后才带金额原值", () => {
    const inv = summarizeCurrencies({ books, assets, bills, dumpValues: true });
    assert.deepEqual(inv.samples[0]?.values, { money: 1.234, extra: { curr: "KWD" } });
  });

  it("判读结论会指出「有非 CNY 账单」与「脱敏」", () => {
    const inv = summarizeCurrencies({ books, assets, bills });
    const text = inv.notes.join("\n");
    assert.match(text, /2 条非 CNY 账单/);
    assert.match(text, /KWD/);
    assert.match(text, /QIANJI_DUMP_FOREIGN=1/);
  });

  it("没有外币时明确给出「可继续单币种」的结论", () => {
    const inv = summarizeCurrencies({
      books,
      assets,
      bills: [bill("1730000000000000005", "-1", 10, { curr: "CNY" })],
    });
    assert.deepEqual(inv.samples, []);
    assert.match(inv.notes.join("\n"), /都是 CNY/);
  });

  it("空镜像不会崩，并提示先同步", () => {
    const inv = summarizeCurrencies({ books: [], assets: [], bills: [] });
    assert.deepEqual(inv.bills, {});
    assert.match(inv.notes.join("\n"), /先跑 qianji_sync/);
    assert.equal(formatInventory(inv).length > 0, true);
  });

  it("渲染结果不含备注正文", () => {
    const inv = summarizeCurrencies({ books, assets, bills });
    const text = formatInventory(inv).join("\n");
    assert.equal(text.includes("备注内容不该出现在诊断里"), false);
    assert.match(text, /备注长度=12/);
    assert.match(text, /【外币诊断/);
  });
});
