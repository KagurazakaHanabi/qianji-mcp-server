#!/usr/bin/env node
/**
 * stdio 入口：MCP 客户端（Claude Desktop / Cursor / Codex 等）把本进程当子进程拉起。
 *
 * 纪律：
 *   - stdout 归 MCP 协议独占，任何日志只能走 stderr；
 *   - 启动时**不**登录、不联网，第一次工具调用才触发（否则客户端启动就卡住）；
 *   - 退出时关掉 SQLite 连接，避免 WAL 残留。
 */
import { join } from "node:path";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { loadConfig } from "./config.js";
import { toQianjiError } from "./core/errors.js";
import { loadRemarkStyleCached } from "./core/remark-style.js";
import { createServer } from "./mcp/server.js";
import { Mirror } from "./mirror.js";
import { HttpQianjiPort } from "./ports/http-adapter.js";
import { QianjiService } from "./services/qianji-service.js";
import { QianjiWriteService } from "./services/write-service.js";

function log(message: string): void {
  process.stderr.write(`[qianji-mcp-server] ${message}\n`);
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const mirror = new Mirror(cfg.dbPath);
  const port = new HttpQianjiPort(cfg);
  const service = new QianjiService(cfg, port, mirror);
  // 备注风格：QIANJI_REMARK_STYLE 指定，否则用工作目录下的 data/remark-style.json（存在才生效）。
  // 传函数而不是快照：改完文件下一次记账就生效，不用重启（MCP server 是长驻进程）。
  const remarkStylePath = cfg.remarkStylePath ?? join(process.cwd(), "data", "remark-style.json");
  const writeService = new QianjiWriteService(cfg, port, mirror, service, () => loadRemarkStyleCached(remarkStylePath));
  const server = createServer({ service, writeService, mirror, toolProfile: cfg.toolProfile });
  const transport = new StdioServerTransport();

  const shutdown = (signal: string): void => {
    log(`收到 ${signal}，正在退出`);
    try {
      service.dispose();
    } catch {
      /* 退出路径上不再抛 */
    }
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await server.connect(transport);
  log(
    `已就绪：${cfg.baseUrl} · 地区 ${cfg.region}/${cfg.line} · 画像 ${cfg.profile.id} · 镜像 ${cfg.dbPath}`,
  );
}

main().catch((e: unknown) => {
  const err = toQianjiError(e);
  log(`启动失败 [${err.kind}] ${err.message}`);
  if (err.hint) log(`提示：${err.hint}`);
  process.exit(1);
});
