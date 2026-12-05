/**
 * 时间解析回归测试。
 *
 * 重点：字符串时间一律按「运行环境时区」解释，不写死 JST。
 * 用 process.env.TZ 切时区来验证同一串本地时间在不同时区得到不同的 epoch；
 * QIANJI_TZ 覆盖也在同一套逻辑里。
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  describeTimeZone,
  formatLocal,
  isValidTimeZone,
  parseLocalTime,
  timeZoneName,
  zoneOffsetSeconds,
} from "../src/core/localtime.js";
import { parseClock, resolveRange } from "../src/mcp/server.js";

const savedTz = process.env["TZ"];
const savedOverride = process.env["QIANJI_TZ"];

function setTz(tz: string | undefined): void {
  if (tz === undefined) delete process.env["TZ"];
  else process.env["TZ"] = tz;
}

function clearOverride(): void {
  delete process.env["QIANJI_TZ"];
}

describe("本地时间解析（系统时区）", () => {
  beforeEach(() => {
    clearOverride();
  });

  afterEach(() => {
    setTz(savedTz);
    if (savedOverride === undefined) delete process.env["QIANJI_TZ"];
    else process.env["QIANJI_TZ"] = savedOverride;
  });

  it("纽约夏令时切换日以次日本地零点作为上界", () => {
    const options = { timeZone: "America/New_York" };
    for (const [date, hours] of [["2026-03-08", 23], ["2026-11-01", 25]] as const) {
      const start = parseLocalTime(date, options)!;
      const end = parseLocalTime(date, { ...options, endOfDay: true })!;
      assert.equal(end + 1 - start, hours * 3600);
    }
  });

  it("同一串本地时间在不同系统时区解析成不同 epoch", () => {
    setTz("Asia/Tokyo");
    const tokyo = parseLocalTime("2026-11-15 02:04");
    setTz("America/New_York");
    const ny = parseLocalTime("2026-11-15 02:04");
    setTz("UTC");
    const utc = parseLocalTime("2026-11-15 02:04");

    assert.equal(utc, Date.UTC(2026, 10, 15, 2, 4) / 1000);
    assert.equal(tokyo, utc - 9 * 3600);
    assert.equal(ny, utc + 5 * 3600, "2026-11-15 纽约已过夏令时，偏移 -5h");
  });

  it("只给日期时按本地 00:00 解释（不是 UTC 00:00）", () => {
    setTz("Asia/Tokyo");
    const sec = parseLocalTime("2026-11-15");
    assert.equal(sec, Math.floor(new Date(2026, 10, 15, 0, 0, 0, 0).getTime() / 1000));
    assert.equal(sec, Date.UTC(2026, 10, 14, 15, 0, 0) / 1000);
  });

  it("endOfDay 取当天 23:59:59", () => {
    setTz("Asia/Tokyo");
    const start = parseLocalTime("2026-11-15", { endOfDay: false });
    const end = parseLocalTime("2026-11-15", { endOfDay: true });
    assert.equal(end! - start!, 86_399);
  });

  it("带偏移的 ISO 时间按偏移解释，不受系统时区影响", () => {
    setTz("Asia/Tokyo");
    assert.equal(parseLocalTime("2026-11-15T02:04:00Z"), Date.UTC(2026, 10, 15, 2, 4) / 1000);
    assert.equal(parseLocalTime("2026-11-15T02:04:00+05:00"), Date.UTC(2026, 10, 14, 21, 4) / 1000);
    setTz("America/New_York");
    assert.equal(parseLocalTime("2026-11-15T02:04:00Z"), Date.UTC(2026, 10, 15, 2, 4) / 1000);
  });

  it("纯数字仍当作 Unix 秒；解析不了返回 undefined", () => {
    assert.equal(parseLocalTime("1794675840"), 1794675840);
    assert.equal(parseLocalTime("2026-13-01"), undefined);
    assert.equal(parseLocalTime("哈哈"), undefined);
    assert.equal(parseLocalTime("   "), undefined);
  });

  it("parseClock 与 parseLocalTime 口径一致（写入时间走同一条路）", () => {
    setTz("Asia/Tokyo");
    assert.equal(parseClock("2026-11-15 02:04"), parseLocalTime("2026-11-15 02:04"));
    assert.equal(parseClock("2026-11-15"), parseLocalTime("2026-11-15"));
    assert.equal(parseClock(1794675840), 1794675840);
    assert.throws(() => parseClock("哈哈"), /无法解析 time/);
  });

  it("resolveRange 的 month 边界按本地时区算", () => {
    setTz("Asia/Tokyo");
    const range = resolveRange({ month: "2026-11" });
    assert.equal(range.fromTime, Math.floor(new Date(2026, 10, 1, 0, 0, 0, 0).getTime() / 1000));
    assert.equal(range.toTime, Math.floor(new Date(2026, 11, 1, 0, 0, 0, 0).getTime() / 1000) - 1);
  });
});

describe("时区覆盖（QIANJI_TZ）", () => {
  afterEach(() => {
    setTz(savedTz);
    if (savedOverride === undefined) delete process.env["QIANJI_TZ"];
    else process.env["QIANJI_TZ"] = savedOverride;
  });

  it("QIANJI_TZ 优先于系统时区", () => {
    setTz("UTC");
    process.env["QIANJI_TZ"] = "Asia/Tokyo";
    assert.equal(timeZoneName(), "Asia/Tokyo");
    assert.equal(zoneOffsetSeconds(), 32_400);
    assert.equal(parseLocalTime("2026-11-15 02:04"), Date.UTC(2026, 10, 14, 17, 4) / 1000);
    assert.match(describeTimeZone(), /^Asia\/Tokyo \(UTC\+09:00\)$/);
  });

  it("覆盖时区按时刻算偏移，夏令时不会错", () => {
    setTz("UTC");
    process.env["QIANJI_TZ"] = "America/New_York";
    const summer = Math.floor(Date.UTC(2026, 6, 15, 12, 0, 0) / 1000); // 7 月：EDT -4h
    const winter = Math.floor(Date.UTC(2026, 0, 15, 12, 0, 0) / 1000); // 1 月：EST -5h
    assert.equal(zoneOffsetSeconds(summer), -4 * 3600);
    assert.equal(zoneOffsetSeconds(winter), -5 * 3600);
    // 本地 2026-07-15 12:00（纽约）= 16:00 UTC
    assert.equal(parseLocalTime("2026-07-15 12:00"), Date.UTC(2026, 6, 15, 16, 0, 0) / 1000);
    // 本地 2026-01-15 12:00（纽约）= 17:00 UTC
    assert.equal(parseLocalTime("2026-01-15 12:00"), Date.UTC(2026, 0, 15, 17, 0, 0) / 1000);
  });

  it("formatLocal 按生效时区渲染", () => {
    setTz("UTC");
    process.env["QIANJI_TZ"] = "Asia/Tokyo";
    const sec = Date.UTC(2026, 10, 14, 17, 4) / 1000;
    const text = formatLocal(sec);
    assert.match(text, /2026/);
    assert.match(text, /02:04/);
  });

  it("isValidTimeZone 能挡住乱写", () => {
    assert.equal(isValidTimeZone("Asia/Tokyo"), true);
    assert.equal(isValidTimeZone("Mars/Olympus"), false);
    assert.equal(isValidTimeZone(""), false);
  });
});
