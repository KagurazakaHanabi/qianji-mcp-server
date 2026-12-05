import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_REMARK_STYLE,
  applyAlias,
  formatRemark,
  loadRemarkStyle,
  loadRemarkStyleCached,
  type RemarkStyle,
} from "../src/core/remark-style.js";

const STYLE: RemarkStyle = {
  separator: "　",
  itemSeparator: "／",
  aliases: { "ExampleSuper 中央店": "示例超市", "SampleBurger　駅前店": "汉堡店" },
};

describe("备注风格", () => {
  it("默认风格：商户 + 全角空格 + 明细用全角斜杠分隔", () => {
    const text = formatRemark(DEFAULT_REMARK_STYLE, {
      merchant: "ExampleSuper 中央店",
      items: ["三明治", "气泡水"],
    });
    assert.equal(text, "ExampleSuper 中央店　三明治／气泡水");
  });

  it("别名替换：商户名按配置缩写", () => {
    const text = formatRemark(STYLE, { merchant: "ExampleSuper 中央店", items: ["苹果"] });
    assert.equal(text, "示例超市　苹果");
  });

  it("别名替换：包含关系的长店名整名替换（不留分店后缀）", () => {
    assert.equal(applyAlias(STYLE, "SampleBurger　駅前店 限定"), "汉堡店");
  });

  it("别名替换：连锁店的具体分店名一律折叠到品牌名", () => {
    const style: RemarkStyle = {
      separator: "　",
      itemSeparator: "　",
      aliases: { SampleMart: "コンビニ", サンプルマート: "コンビニ" },
    };
    assert.equal(applyAlias(style, "SampleMart中央店"), "コンビニ");
    assert.equal(applyAlias(style, "サンプルマート駅前店"), "コンビニ");
    assert.equal(applyAlias(style, "SampleMart"), "コンビニ");
  });

  it("别名替换：商品明细也走同一张表（小票时简时繁统一写法）", () => {
    const style: RemarkStyle = {
      separator: "　",
      itemSeparator: "　",
      aliases: { カップ麺: "麺" },
    };
    const text = formatRemark(style, {
      merchant: "SampleMart",
      items: ["カップ麺 大盛", "カップ麺", "お茶"],
    });
    assert.equal(text, "SampleMart　麺　麺　お茶");
  });

  it("改完配置文件下一笔记账就生效（按 mtime+size 缓存，不用重启）", () => {
    const dir = mkdtempSync(join(tmpdir(), "qianji-remark-hot-"));
    try {
      const path = join(dir, "style.json");
      writeFileSync(path, JSON.stringify({ aliases: { "ExampleSuper 中央店": "示例超市" } }), "utf8");
      assert.equal(applyAlias(loadRemarkStyleCached(path), "ExampleSuper 中央店"), "示例超市");

      writeFileSync(path, JSON.stringify({ aliases: { "ExampleSuper 中央店": "示例超市", SampleMart: "コンビニ" } }), "utf8");
      assert.equal(applyAlias(loadRemarkStyleCached(path), "SampleMart西口店"), "コンビニ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("分隔符可以是全角空格（trim 会吃掉 U+3000，不能拿 trim 判断）", () => {
    const dir = mkdtempSync(join(tmpdir(), "qianji-remark-sep-"));
    try {
      const path = join(dir, "style.json");
      writeFileSync(path, JSON.stringify({ separator: "　", itemSeparator: "　" }), "utf8");
      const style = loadRemarkStyle(path);
      assert.equal(style.separator, "　");
      assert.equal(style.itemSeparator, "　");
      assert.equal(
        formatRemark(style, { merchant: "SampleMart中央店", items: ["カップ麺 大盛", "お茶"] }),
        "SampleMart中央店　カップ麺 大盛　お茶",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("分隔符写成空串时回落到默认值", () => {
    const dir = mkdtempSync(join(tmpdir(), "qianji-remark-sep2-"));
    try {
      const path = join(dir, "style.json");
      writeFileSync(path, JSON.stringify({ separator: "", itemSeparator: "" }), "utf8");
      const style = loadRemarkStyle(path);
      assert.equal(style.separator, DEFAULT_REMARK_STYLE.separator);
      assert.equal(style.itemSeparator, DEFAULT_REMARK_STYLE.itemSeparator);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("备注风格：自定义分隔符立即生效", () => {
    const style: RemarkStyle = { separator: " ", itemSeparator: ", ", aliases: {} };
    assert.equal(formatRemark(style, { merchant: "ExampleSuper", items: ["A", "B"], note: "现金" }), "ExampleSuper A, B 现金");
  });

  it("全空时返回 undefined（调用方据此省略 remark）", () => {
    assert.equal(formatRemark(STYLE, {}), undefined);
    assert.equal(formatRemark(STYLE, { merchant: "  ", items: [] }), undefined);
  });

  it("备注长度上限 500 字符", () => {
    const long = "あ".repeat(400);
    assert.equal(formatRemark(STYLE, { merchant: long, items: [long] })?.length, 500);
  });

  it("配置文件缺失或损坏时回落到默认风格，不抛异常", () => {
    assert.deepEqual(loadRemarkStyle(undefined), DEFAULT_REMARK_STYLE);
    assert.deepEqual(loadRemarkStyle(join(tmpdir(), "definitely-not-here", "x.json")), DEFAULT_REMARK_STYLE);

    const dir = mkdtempSync(join(tmpdir(), "qianji-remark-"));
    try {
      const bad = join(dir, "bad.json");
      writeFileSync(bad, "{not json", "utf8");
      assert.deepEqual(loadRemarkStyle(bad), DEFAULT_REMARK_STYLE);

      const good = join(dir, "good.json");
      writeFileSync(good, JSON.stringify({ separator: "|", aliases: { A: "B" } }), "utf8");
      const loaded = loadRemarkStyle(good);
      assert.equal(loaded.separator, "|");
      assert.equal(loaded.itemSeparator, "／");
      assert.equal(applyAlias(loaded, "A"), "B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
