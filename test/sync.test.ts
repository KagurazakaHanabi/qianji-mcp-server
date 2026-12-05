import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Config } from "../src/config.js";
import { CLIENT_PROFILES } from "../src/core/protocol.js";
import { Mirror } from "../src/mirror.js";
import { QianjiService } from "../src/services/qianji-service.js";
import { HttpQianjiPort } from "../src/ports/http-adapter.js";
import { FixturePort, fixtureDir } from "./support/fixture-port.js";

let dir: string;
let mirror: Mirror;
let port: FixturePort;
let service: QianjiService;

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

// 多个测试文件会被载入同一进程，钩子必须包在 describe 里，避免顶层钩子互相污染。
describe("QianjiService", () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qianji-sync-"));
  const dbPath = join(dir, "sync.db");
  mirror = new Mirror(dbPath);
  port = new FixturePort(fixtureDir());
  service = new QianjiService(testConfig(dbPath), port, mirror);
});

afterEach(() => {
  service.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("sync 全链路（夹具）", () => {
  it("默认等待预算覆盖约 8 秒的冷启动目录，历史拉取在第 15 秒转后台", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const login = port.login.bind(port), pull = port.syncPull.bind(port);
    port.login = async () => {
      await new Promise(resolve => setTimeout(resolve, 8100));
      return login();
    };
    let release!: () => void;
    const pageGate = new Promise<void>(resolve => { release = resolve; });
    port.syncPull = async input => { await pageGate; return pull(input); };
    const done = service.sync();
    const accounts = service.listAssets();
    let returned = false;
    const reply = service.syncForTool({}).then(r => { returned = true; return r; });
    t.mock.timers.tick(8100);
    try {
      assert.ok((await accounts).length > 0);
      t.mock.timers.tick(6899);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(returned, false);
      t.mock.timers.tick(1);
      assert.equal("syncing" in await reply, true);
    } finally { release(); await done; }
  });

  it("同一 SQLite 镜像的另一个实例能查看进度，不能重复启动全量任务", async () => {
    const remoteMirror = new Mirror(mirror.path);
    const remotePort = new FixturePort(fixtureDir());
    const other = new QianjiService(testConfig(mirror.path), remotePort, remoteMirror);
    const login = port.login.bind(port);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    port.login = async () => { await gate; return login(); };
    const done = service.sync();
    try {
      const before = await service.status();
      await assert.rejects(other.listBills({ limit: 1 }), { code: "syncing" });
      assert.equal((await other.status()).sync?.jobId, before.sync?.jobId);
      release();
      await done;
      assert.equal((await other.listBills({ limit: 5 })).bills.length, 2);
      assert.equal(remotePort.syncCalls.length, 0);
      assert.equal((await other.status()).sync?.phase, "complete");
    } finally { release(); await done; other.dispose(); }
  });

  it("账户目录每轮只拉一次，分类失败单独报告，修复后目录可用", async () => {
    const assets = port.assetList.bind(port), cats = port.categoryList.bind(port);
    let accountRequests = 0;
    const books: string[] = [];
    port.assetList = id => { accountRequests++; return assets(id); };
    port.categoryList = async id => { books.push(id); return cats(id); };
    await service.sync();
    assert.equal(accountRequests, 1);
    assert.deepEqual(books.sort(), ["-1", "880001"]);
    port.categoryList = async id => {
      if (id === "880001") throw new Error("模拟目录断连");
      return cats(id);
    };
    await service.sync();
    const status = await service.status();
    assert.equal(status.mirror.initialSyncComplete, true);
    assert.equal(status.catalogsReady, false);
    assert.match(status.sync?.catalogError ?? "", /目录断连/);
    assert.deepEqual(status.catalogs?.categoryBooks, ["-1"]);
    assert.ok(status.catalogs?.accounts);
    assert.ok((await service.listCategories("-1")).length);
    assert.ok((await service.listAssets()).length);
    await assert.rejects(service.listCategories(), { code: "catalog_unavailable" });
    await service.sync();
    port.categoryList = cats;
    assert.ok((await service.listCategories()).length);
    await service.sync();
    assert.equal((await service.status()).catalogsReady, true);
  });

  it("进程中断遗留在途状态时能报告失败，下一轮从完整水位恢复", async () => {
    const truncated = await service.sync({ maxPages: 1 });
    assert.ok(truncated.truncated);
    const prior = (await service.status()).sync!;
    mirror.setMeta("sync_job", JSON.stringify({ ...prior, phase: "bills" }));
    const interrupted = await service.status();
    assert.equal(interrupted.sync?.phase, "failed");
    assert.equal(interrupted.mirror.initialSyncComplete, false);
    assert.equal((await service.listBills({ limit: 10 })).bills.length, 2);
    assert.equal(port.syncCalls[1]?.lastTimes["-1"], 0);
    assert.notEqual((await service.status()).sync?.jobId, prior.jobId);
  });

  it("真实 HTTP 适配器只重试抖动的第二页，保留整轮水位与服务端游标", async t => {
    const cfg = testConfig(mirror.path);
    const http = new HttpQianjiPort(cfg);
    const reader = new QianjiService(cfg, http, mirror);
    const bodies: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const fixture = (name: string) => new Response(readFileSync(join(fixtureDir(), name), "utf8"));
      if (url.endsWith("/account/login")) return fixture("login.json");
      assert.equal(url, "https://fixture.invalid/syncv2/pull");
      bodies.push(String(init.body));
      if (bodies.length === 2) throw new DOMException("模拟读超时", "TimeoutError");
      return fixture(bodies.length === 1 ? "sync_page1.json" : "sync_page2.json");
    });
    const summary = await reader.sync({ refreshCatalogs: false });
    assert.equal(summary.pages, 2);
    assert.equal(summary.truncated, false);
    assert.equal(bodies.length, 3);
    assert.equal(bodies[1], bodies[2]);
    assert.equal(new URLSearchParams(bodies[1]).get("pagesign"), "sig_page_2");
    assert.equal(mirror.getWatermark("-1"), 1762000000);
    http.dispose();
  });

  it("分页换线共用三次预算，永久错误立即返回，失败保留水位", async t => {
    const cfg = testConfig(mirror.path);
    const http = new HttpQianjiPort({ ...cfg, baseUrls: [cfg.baseUrl, "https://backup.invalid"] });
    const reader = new QianjiService(cfg, http, mirror);
    const hosts: string[] = [];
    let status = 503;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.endsWith("/account/login")) return new Response(readFileSync(join(fixtureDir(), "login.json"), "utf8"));
      hosts.push(new URL(url).hostname);
      return new Response("", { status });
    });
    await assert.rejects(reader.sync({ refreshCatalogs: false }), /503/);
    assert.deepEqual(hosts, ["fixture.invalid", "backup.invalid", "fixture.invalid"]);
    status = 400;
    await assert.rejects(reader.sync({ refreshCatalogs: false }), /400/);
    assert.equal(hosts.length, 4);
    assert.equal(mirror.getWatermark("-1"), 0);
    assert.equal((await reader.status()).sync?.phase, "failed");
    http.dispose();
  });
  it("翻完所有页、写入账单、处理删除、刷新目录", async () => {
    const summary = await service.sync();

    assert.equal(summary.pages, 2);
    assert.equal(summary.billsSeen, 3); // 第 1 页 2 条 + 第 2 页 1 条
    assert.equal(summary.billsDeleted, 1);
    assert.equal(summary.truncated, false);
    assert.equal(summary.catalogs.books, 2);
    assert.equal(summary.catalogs.assets, 2);
    // 分类：夹具 3 个父级 + 2 个子级；同步流里那条 id=1100 是重复更新，不该翻倍
    assert.equal(summary.catalogs.categories, 5);
    assert.equal(summary.loggedInAs, "fixture@example.com");
  });

  it("第二页用服务端给的 pagesign 请求（不是本地自增 offset）", async () => {
    await service.sync();
    assert.equal(port.syncCalls.length, 2);
    assert.equal(port.syncCalls[0]!.pageSign, "");
    assert.equal(port.syncCalls[1]!.pageSign, "sig_page_2");
  });

  it("增量同步把水位线带上来，不再从头拉", async () => {
    await service.sync();
    assert.equal(mirror.getWatermark("-1"), 1762000000);

    await service.sync();
    const second = port.syncCalls.at(-1)!;
    assert.equal(second.lastTimes["-1"], 1762000000);
  });

  it("full=true 时水位归零重新全量", async () => {
    await service.sync();
    await service.sync({ full: true });
    assert.equal(port.syncCalls.at(-1)!.lastTimes["-1"], 0);
  });

  it("账单 id 全链路保持 19 位字符串", async () => {
    await service.sync();
    const { bills } = await service.listBills({ limit: 10 });
    assert.equal(bills.length, 2); // 3 条写入 − 1 条删除
    for (const b of bills) {
      assert.equal(typeof b.id, "string");
      assert.equal(b.id.length, 19);
    }
    assert.equal(bills[0]!.id, "1730000000000000003");
    assert.equal(bills[0]!.moneyCents, 8880);
    assert.equal(bills[0]!.cateName, "三餐");
  });

  it("分类名可以反查 id，方便模型用人话查询", async () => {
    await service.sync();
    const { bills } = await service.listBills({ limit: 10, categoryName: "午餐" });
    assert.equal(bills.length, 1);
    assert.equal(bills[0]!.cateId, 1001);
  });

  it("统计：给全量范围时，支出=两笔、收入被删掉", async () => {
    await service.sync();
    const stat = await service.stats({ dimension: "category", fromTime: 0, toTime: 4_102_444_800 });
    assert.equal(stat.expenseCents, 2550 + 8880);
    assert.equal(stat.incomeCents, 0);
    assert.equal(stat.count, 2);
  });
});

describe("ensureSynced：镜像为空时自动补一次", () => {
  it("第一次 listBills 会触发同步，用户不会看到空结果", async () => {
    assert.equal(mirror.billSummary().count, 0);
    const page = await service.listBills({ limit: 10 });
    assert.equal(page.bills.length, 2);
    assert.ok(port.syncCalls.length > 0);
  });
});

it("跨 API 地区重启时原账号可离线查询并复用水位，其他账号仍被拒绝", async () => {
  await service.sync();
  const reopened = new Mirror(mirror.path);
  const offline = new FixturePort(fixtureDir());
  try {
    const cfg = testConfig(reopened.path);
    assert.throws(() => new QianjiService({ ...cfg, email: "another@example.invalid" }, offline, reopened), /其他钱迹账号/);
    const same = new QianjiService({ ...cfg, region: "overseas", line: "client-qianjiga" }, offline, reopened);
    assert.equal(reopened.getWatermark("-1"), 1762000000);
    assert.equal((await same.listBills({ limit: 10 })).bills.length, 2);
    assert.equal(offline.syncCalls.length, 0);
  } finally {
    reopened.close();
  }
});

describe("status", () => {
  it("报告镜像规模与协议版本", async () => {
    await service.sync();
    const status = await service.status();
    assert.equal(status.ok, true);
    assert.equal(status.mirror.books, 2);
    assert.equal(status.mirror.bills, 2);
    assert.ok(status.protocolImplVersion);
    assert.ok(status.limitHints.length > 0);
  });
});

describe("同步截断", () => {
  it("首次同步跨过第 20 页后才返回完整统计，完成标记持久化", async () => {
    const original = port.syncPull.bind(port);
    let calls = 0;
    port.syncPull = async (input) => {
      const page = await original(input);
      calls++;
      const bill = page.bills[0]!;
      return { ...page, bills: [{ ...bill, id: String(calls), moneyCents: 100, type: 0 }],
        deletedBillIds: [], hasMore: calls < 21, nextOffset: calls, nextPageSign: String(calls) };
    };
    const stats = await service.stats({ dimension: "category" });
    assert.equal(stats.count, 21);
    assert.equal(stats.expenseCents, 2100);
    assert.equal((await service.status()).mirror.initialSyncComplete, true);
    assert.equal((await service.listBills({ limit: 30 })).bills.length, 21);
    assert.equal(calls, 21);
  });

  it("达到首次自动同步上限时拒绝返回部分结果，可从零水位补全", async () => {
    const original = port.syncPull.bind(port);
    port.syncPull = async (input) => ({ ...await original(input), hasMore: true });
    await assert.rejects(service.stats({ dimension: "type" }), /镜像仍不完整/);
    assert.equal((await service.status()).mirror.initialSyncComplete, false);
    assert.ok(mirror.billSummary().count > 0);
    port.syncPull = original;
    const result = await service.listBills({ limit: 10 });
    assert.equal(result.bills.length, 2);
    assert.equal(port.syncCalls.at(-1)?.lastTimes["-1"], 0);
    assert.equal((await service.status()).mirror.initialSyncComplete, true);
  });

  it("没翻完就不推进水位：数据保留，下次仍从旧水位重拉（upsert 幂等）", async () => {
    const summary = await service.sync({ maxPages: 1 });
    assert.equal(summary.truncated, true);
    assert.equal(summary.pages, 1);
    assert.equal(summary.billsSeen, 2); // 第一页的账单已经落库
    assert.equal(mirror.getWatermark("-1"), 0); // 但水位不动

    await service.sync();
    assert.equal(port.syncCalls[1]!.lastTimes["-1"], 0); // 第二轮仍从 0 起拉
    assert.equal(mirror.getWatermark("-1"), 1762000000);
  });
});
});
