/**
 * 客户端画像回归测试。
 *
 * 重点保护 2026-11-04 抓包对齐的那套「官方 Windows 4.5.11」profile：默认画像必须是
 * fltwin，且真正发出去的 header 要带上 fltwin 的 pkg / os / devbrand / user-agent。
 * 这些字段任何一个掉了，服务端都可能判定成另一个客户端，签名行为会跟着变。
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Config } from "../src/config.js";
import { CLIENT_PROFILES, DEFAULT_PROFILE_ID } from "../src/core/protocol.js";
import { createTok, md5 } from "../src/core/sign.js";
import { HttpQianjiPort } from "../src/ports/http-adapter.js";

describe("客户端画像", () => {
  it("默认画像是 fltwin（官方 Windows 4.5.11）", () => {
    assert.equal(DEFAULT_PROFILE_ID, "fltwin");
    const profile = CLIENT_PROFILES[DEFAULT_PROFILE_ID]!;
    assert.equal(profile.mk, "fltwin");
    assert.equal(profile.pkg, "com.litangtech.qianji.fltwin");
    assert.equal(profile.os, "7");
    assert.equal(profile.vsn, "4.5.11");
    assert.equal(profile.vs, "1582");
    assert.equal(profile.devbrand, "Windows");
    assert.equal(profile.userAgent, "Dart/3.11 (dart:io)");
    assert.equal(profile.reqidStrategy, "uuid");
  });

  it("osvs 保留抓包时的 URL 编码形态（不要 decode）", () => {
    const osvs = CLIENT_PROFILES["fltwin"]!.osvs;
    assert.ok(osvs.startsWith("%22Windows%2010%20Home%20China%22"));
    assert.ok(osvs.includes("19045"));
  });

  it("Android 老画像仍然保留，可以切换回去", () => {
    assert.equal(CLIENT_PROFILES["4.3.7"]!.mk, "qianji");
    assert.equal(CLIENT_PROFILES["4.3.7"]!.reqidStrategy, "uuid");
    assert.equal(CLIENT_PROFILES["4.5.1b3"]!.reqidStrategy, "derived");
  });
});

describe("HttpQianjiPort 的 header 组装", () => {
  const realFetch = globalThis.fetch;
  let seen: { url: string; headers: Record<string, string>; body: string } | undefined;

  beforeEach(() => {
    seen = undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      seen = { url: String(input), headers, body: String(init?.body ?? "") };
      // ec=8888 = 服务端认为「通路和签名没问题，只是账号密码不对」
      return new Response(JSON.stringify({ ec: 8888, em: "假凭证", data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function makeConfig(): Config {
    return {
      email: "test@example.invalid",
      pwdHash: md5("dummy-password"),
      baseUrl: "https://api.qianjiapp.com",
      baseUrls: ["https://api.qianjiapp.com"],
      region: "cn" as const,
      line: "client-api" as const,
      lineFallback: false,
      dbPath: ":memory:",
      defaultBookId: "-1",
      timeoutMs: 5_000,
      devname: "qianji-mcp-server-test",
      profile: CLIENT_PROFILES["fltwin"]!,
    };
  }

  it("probe() 发出的登录请求带 fltwin 的 pkg / os / devbrand / user-agent", () => {
    const port = new HttpQianjiPort(makeConfig());
    return port.probe().then((result) => {
      assert.equal(result.ok, true);
      assert.equal(result.upstreamEc, 8888);
      assert.ok(seen, "没有发出请求");
      assert.equal(seen!.url, "https://api.qianjiapp.com/account/login");
      const h = seen!.headers;
      assert.equal(h["ctrl"], "account");
      assert.equal(h["act"], "login");
      assert.equal(h["mk"], "fltwin");
      assert.equal(h["pkg"], "com.litangtech.qianji.fltwin");
      assert.equal(h["os"], "7");
      assert.equal(h["devbrand"], "Windows");
      assert.equal(h["user-agent"], "Dart/3.11 (dart:io)");
      assert.match(h["reqidv2"] ?? "", /^[0-9a-f]{32}$/);
      assert.equal(h["tok"], createTok(h["reqidv2"]!, "account", "login"));
      assert.match(seen!.body, /v=probe%40qianji-mcp-server\.invalid/);
    });
  });

  it("timezoneoffset 按本机时区算，不写死 28800", async () => {
    const port = new HttpQianjiPort(makeConfig());
    await port.probe();
    const expected = String(-new Date().getTimezoneOffset() * 60);
    assert.equal(seen?.headers["timezoneoffset"], expected);
  });
});
