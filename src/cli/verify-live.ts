/**
 * 真实账号联调：`QIANJI_VERIFY_LIVE=1 npm run verify:live`
 *
 * 与单测的区别：这里会**真的**登录你的钱迹账号并拉取账单，只打到本地临时镜像，
 * 用于确认「协议还能用」。因为会产生真实网络请求，必须显式设环境变量才允许跑。
 *
 * 输出只打印条数/时间范围/前 3 条的脱敏摘要，不打印备注全文，方便贴到 issue 里。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config } from "../config.js";
import { loadConfig } from "../config.js";
import { toQianjiError } from "../core/errors.js";
import { formatInventory, summarizeCurrencies } from "../diagnostics.js";
import { Mirror } from "../mirror.js";
import { HttpQianjiPort } from "../ports/http-adapter.js";
import { QianjiService } from "../services/qianji-service.js";

async function main(): Promise<void> {
  if (process.env["QIANJI_VERIFY_LIVE"] !== "1") {
    process.stderr.write("拒绝执行：请显式设置 QIANJI_VERIFY_LIVE=1（会真实登录并拉取账单）。\n");
    process.exit(2);
  }

  const base: Config = loadConfig();
  const dir = mkdtempSync(join(tmpdir(), "qianji-verify-"));
  const cfg: Config = { ...base, dbPath: join(dir, "verify.db") };
  const mirror = new Mirror(cfg.dbPath);
  const port = new HttpQianjiPort(cfg);
  const service = new QianjiService(cfg, port, mirror);

  const steps: string[] = [];
  try {
    // 1) 登录
    const login = await service.ensureLogin();
    steps.push(`登录成功：${login.userName || login.email}（uid ${login.userId}，账本 ${login.books.length} 个）`);

    // 2) 探测签名
    const probe = await service.probe({ withCredentials: true });
    steps.push(`probe: ok=${probe.ok} ec=${probe.upstreamEc ?? "-"} 延迟=${probe.latencyMs}ms`);

    // 3) 小批量同步（两页封顶，够验证协议了；后续只读本轮已落库的镜像，避免触发 ensureSynced 重拉全量）
    const summary = await service.sync({ maxPages: 2 });
    steps.push(
      `同步：${summary.pages} 页${summary.truncated ? "（已按 2 页截断）" : ""}，新增/更新 ${summary.billsSeen} 条，删除 ${summary.billsDeleted} 条，` +
        `分类 ${summary.catalogs.categories} 个，账户 ${summary.catalogs.assets} 个，耗时 ${summary.tookMs}ms`,
    );

    // 4) 查询 + 统计（直接读本地镜像，不触发二次全量同步）
    const bills = mirror.listBills({ limit: 3 });
    steps.push(`最近账单 ${bills.rows.length} 条：`);
    for (const b of bills.rows) {
      steps.push(
        `  - id=${b.id.slice(0, 6)}… type=${b.type} money=${(b.moneyCents / 100).toFixed(2)} ${b.currency} ` +
          `time=${new Date(b.time * 1000).toISOString().slice(0, 10)} cate=${b.cateName ?? b.cateId} ` +
          `备注长度=${b.remark.length}`,
      );
    }

    const stats = mirror.aggregate("category", monthRange());
    const currencySummary = Object.entries(stats.totalsByCurrency)
      .map(([cur, t]) => `${cur}: 支出 ${(t.expenseCents / 100).toFixed(2)} / 收入 ${(t.incomeCents / 100).toFixed(2)}`)
      .join("；") || "无收支记录";
    steps.push(
      `本月统计（category，基于已拉取镜像）：${currencySummary}，分桶 ${stats.buckets.length} 个，排除 ${stats.excludedCount} 条`,
    );

    // 5) 外币诊断：只观察不落库，用来决定金额该按什么单位存
    const books = mirror.listBooks();
    const assets = mirror.listAssets();
    const rawBills = mirror.recentBillRaw(2000);
    steps.push(
      ...formatInventory(
        summarizeCurrencies({
          books: books.map((b) => ({ id: String(b.id), name: b.name, currency: b.currency, raw: b.raw })),
          assets,
          bills: rawBills,
          dumpValues: process.env["QIANJI_DUMP_FOREIGN"] === "1",
        }),
      ),
    );

    process.stdout.write(`\n${steps.join("\n")}\n\n联调通过。\n`);
  } finally {
    service.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

function monthRange(): { fromTime: number; toTime: number } {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000;
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime() / 1000 - 1;
  return { fromTime: Math.floor(from), toTime: Math.floor(to) };
}

main().catch((e: unknown) => {
  const err = toQianjiError(e);
  process.stderr.write(`联调失败 [${err.kind}] ${err.message}\n`);
  if (err.hint) process.stderr.write(`提示：${err.hint}\n`);
  process.exit(1);
});
