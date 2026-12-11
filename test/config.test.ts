import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { loadConfig, loadPartialConfig } from "../src/config.js";
import { QianjiError } from "../src/core/errors.js";

/** 清掉所有会干扰解析的线路环境变量。 */
function clearEnv(): void {
  for (const k of ["QIANJI_REGION", "QIANJI_LINE", "QIANJI_BASE_URL", "QIANJI_LINE_FALLBACK", "QIANJI_TIMEOUT_MS"]) {
    delete process.env[k];
  }
}

describe("地区 / 线路配置", () => {
  afterEach(() => clearEnv());

  it("QIANJI_BOOK_ID 保留超出安全整数范围的原始数字串", () => {
    const original = { ...process.env };
    try {
      process.env.QIANJI_EMAIL = "fixture@example.invalid";
      process.env.QIANJI_PWD_HASH = "0".repeat(32);
      process.env.QIANJI_BOOK_ID = "9007199254740993123";
      assert.equal(loadConfig().defaultBookId, "9007199254740993123");
      process.env.QIANJI_BOOK_ID = "bad";
      assert.throws(() => loadConfig(), /QIANJI_BOOK_ID/);
    } finally {
      for (const key of ["QIANJI_EMAIL", "QIANJI_PWD_HASH", "QIANJI_BOOK_ID"]) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
    }
  });

  it("默认：中国大陆 + client-api，备用线路排在其后", () => {
    clearEnv();
    const cfg = loadPartialConfig();
    assert.equal(cfg.region, "cn");
    assert.equal(cfg.line, "client-api");
    assert.deepEqual(cfg.baseUrls, ["https://api.qianjiapp.com", "https://qianji.xxoojoke.com"]);
    assert.equal(cfg.baseUrl, "https://api.qianjiapp.com");
  });

  it("中国大陆 + client-qianji：首选 qianji.xxoojoke.com，备用 api", () => {
    clearEnv();
    process.env["QIANJI_LINE"] = "client-qianji";
    const cfg = loadPartialConfig();
    assert.deepEqual(cfg.baseUrls, ["https://qianji.xxoojoke.com", "https://api.qianjiapp.com"]);
  });

  it("非中国大陆：只有 client-qianjiga 一条线", () => {
    clearEnv();
    process.env["QIANJI_REGION"] = "overseas";
    const cfg = loadPartialConfig();
    assert.equal(cfg.line, "client-qianjiga");
    assert.deepEqual(cfg.baseUrls, ["https://qianjiga.litangkj.com"]);
  });

  it("地区与线路不匹配时报配置错误，而不是悄悄连别的服务器", () => {
    clearEnv();
    process.env["QIANJI_REGION"] = "overseas";
    process.env["QIANJI_LINE"] = "client-api";
    assert.throws(
      () => loadPartialConfig(),
      (e: unknown) => e instanceof QianjiError && e.kind === "config" && /不匹配/.test(e.message),
    );
  });

  it("QIANJI_LINE_FALLBACK=0 关闭自动回退（只留首选线）", () => {
    clearEnv();
    process.env["QIANJI_LINE_FALLBACK"] = "0";
    assert.deepEqual(loadPartialConfig().baseUrls, ["https://api.qianjiapp.com"]);
  });

  it("QIANJI_BASE_URL 显式覆盖时不做任何线路推导", () => {
    clearEnv();
    process.env["QIANJI_BASE_URL"] = "https://example.invalid/";
    assert.deepEqual(loadPartialConfig().baseUrls, ["https://example.invalid"]);
  });

  it("QIANJI_PWD_HASH 必填且须为 32 位十六进制 MD5（自动转小写）", () => {
    const keys = ["QIANJI_EMAIL", "QIANJI_PWD_HASH"] as const;
    const original = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      process.env["QIANJI_EMAIL"] = "fixture@example.invalid";
      delete process.env["QIANJI_PWD_HASH"];
      assert.throws(
        () => loadConfig(),
        (e: unknown) => e instanceof QianjiError && e.kind === "config" && /QIANJI_PWD_HASH/.test(e.message),
      );

      process.env["QIANJI_PWD_HASH"] = "not-a-md5-hash";
      assert.throws(
        () => loadConfig(),
        (e: unknown) => e instanceof QianjiError && e.kind === "config" && /32 位十六进制 MD5/.test(e.message),
      );

      process.env["QIANJI_PWD_HASH"] = "E10ADC3949BA59ABBE56E057F20F883E";
      assert.equal(loadConfig().pwdHash, "e10adc3949ba59abbe56e057f20f883e");
    } finally {
      for (const k of keys) {
        if (original[k] === undefined) delete process.env[k];
        else process.env[k] = original[k];
      }
    }
  });
});
