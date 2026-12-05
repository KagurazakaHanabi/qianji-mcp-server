/**
 * 写路径真账号自测（一次性脚本，不进主流程）：
 *   1. 完整同步到临时镜像（确认同步完成后才允许写入，避免删账时被同步截断阻塞）；
 *   2. 自动选择可用的 CNY/JPY 账户，记一笔最小测试支出（备注 MCP-M1-SELFTEST）→ 回执 + 回读；
 *   3. 立刻删掉同一笔 → 回执 + 回读；
 *   4. 打印最终残留检查。
 *
 * 运行：QIANJI_VERIFY_LIVE=1 node --env-file-if-exists=.env scripts/m1-selftest.mjs
 * 或者： QIANJI_VERIFY_LIVE=1 npm run verify:m1
 * 如账单页数超过 200 页，可额外传 QIANJI_SELFTEST_MAX_PAGES=500。
 *
 * 会在真实账本里记一笔极小测试支出（CNY 0.01 或 JPY 1，备注 MCP-M1-SELFTEST）然后立刻删掉，净效果为零；
 * 中途失败会打印未删除的账单 id，请手动处理。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../dist/config.js";
import { Mirror } from "../dist/mirror.js";
import { HttpQianjiPort } from "../dist/ports/http-adapter.js";
import { QianjiService } from "../dist/services/qianji-service.js";
import { QianjiWriteService } from "../dist/services/write-service.js";

if (process.env["QIANJI_VERIFY_LIVE"] !== "1") {
  console.error("拒绝执行：先设 QIANJI_VERIFY_LIVE=1");
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "qianji-m1-"));
const base = loadConfig();
const cfg = { ...base, dbPath: join(dir, "m1.db") };
const mirror = new Mirror(cfg.dbPath);
const port = new HttpQianjiPort(cfg);
const read = new QianjiService(cfg, port, mirror);
const write = new QianjiWriteService(cfg, port, mirror, read);

const log = (...a) => console.log(...a);
const SUPPORTED = new Set(["CNY", "JPY"]);
let billId;
try {
  const login = await read.ensureLogin();
  log(`登录 ok：${login.userName}｜本位币 ${login.baseCurrency}｜多币种 ${login.multiCurrency}`);

  const rawMaxPages = process.env["QIANJI_SELFTEST_MAX_PAGES"];
  const maxPages = rawMaxPages ? Number(rawMaxPages) : undefined;
  const sync = await read.sync(Number.isFinite(maxPages) && maxPages > 0 ? { maxPages } : {});
  log(`同步完成：${sync.pages} 页 ${sync.billsSeen} 条${sync.truncated ? "（已截断）" : ""}`);
  if (sync.truncated) {
    throw new Error("首次同步被截断，尚未写入任何测试账单；请调大 QIANJI_SELFTEST_MAX_PAGES 后重试。");
  }

  const assets = await read.listAssets();
  const candidates = assets.filter(
    (a) => !a.raw?._archived && SUPPORTED.has(String(a.raw?.currency ?? "").toUpperCase()),
  );
  const preferredCur = String(login.baseCurrency ?? "").toUpperCase();
  const account =
    candidates.find((a) => String(a.raw?.currency ?? "").toUpperCase() === preferredCur) ?? candidates[0];
  const cats = (await read.listCategories(cfg.defaultBookId)).filter((c) => c.type === 0 && !c.hidden);
  const currency = String(account?.raw?.currency ?? "").toUpperCase();
  log(`候选账户：${account?.name}（id ${account?.id}，${currency}）｜候选分类数：${cats.length}`);
  if (!account) throw new Error("没有可用的 CNY 或 JPY 未归档账户（当前写入仅支持 CNY/JPY）");
  const category = cats.find((c) => c.parentId !== null) ?? cats[0];
  if (!category) throw new Error(`默认账本 ${cfg.defaultBookId} 中没有可用的支出分类`);

  const amount = currency === "JPY" ? 1 : 0.01;
  const added = await write.addBill({
    type: "expense",
    amount,
    account: String(account.id),
    category: String(category.id),
    remark: "MCP-M1-SELFTEST",
    requestId: `m1-selftest-add-${Date.now()}`,
  });
  billId = added.billId;
  log("新增回执：", JSON.stringify(added, null, 2).slice(0, 1200));
  log("镜像核对：", JSON.stringify(mirror.getBill(billId)));

  const receipt = await write.getReceipt(added.requestId);
  log("回执复查 status：", receipt.status);

  const del = await write.deleteBill({ billId, requestId: `m1-selftest-del-${Date.now()}` });
  log("删除回执：", JSON.stringify(del, null, 2).slice(0, 900));
  log("删除后镜像：", JSON.stringify(mirror.getBill(billId)));
  billId = undefined;
} finally {
  if (billId) log(`⚠️ 未删除的测试账单：${billId}（请手动处理）`);
  read.dispose();
  rmSync(dir, { recursive: true, force: true });
}
