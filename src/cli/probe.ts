/**
 * 协议连通性检查：`npm run probe`
 *
 * 只发一个「假凭证登录」请求（不需要真账号）：
 *   - ec=8888（账号密码不匹配）→ 通路正常，签名被接受；
 *   - ec=400404 → 签名算法变了，改 core/protocol.ts + core/sign.ts；
 *   - ec=9002 → 请求参数/版本头形状不对；
 *   - HTML/404/超时 → base URL 或路径变了。
 *
 * 不需要账号密码，可以在任何机器上跑，用来快速判断「上游还活着吗」。
 */
import { loadConfig, loadPartialConfig } from "../config.js";
import { toQianjiError } from "../core/errors.js";
import { HttpQianjiPort } from "../ports/http-adapter.js";
import type { Config } from "../config.js";

const withCredentials = process.argv.includes("--with-credentials");

async function main(): Promise<void> {
  let cfg: Config;
  try {
    cfg = loadConfig();
  } catch {
    // 没配凭证也给跑，只是不能验证登录。
    const partial = loadPartialConfig();
    cfg = {
      email: "probe@local",
      pwdHash: "0".repeat(32),
      baseUrl: partial.baseUrl,
      baseUrls: [partial.baseUrl],
      region: "cn" as const,
      line: "client-api" as const,
      lineFallback: false,
      dbPath: ":memory:",
      defaultBookId: "-1",
      timeoutMs: partial.timeoutMs,
      devname: "qianji-mcp-server-probe",
      profile: partial.profile,
    };
  }

  const port = new HttpQianjiPort(cfg);
  const result = await port.probe({ withCredentials });
  port.dispose();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 2);
}

main().catch((e: unknown) => {
  const err = toQianjiError(e);
  process.stderr.write(`probe 失败 [${err.kind}] ${err.message}\n`);
  process.exit(1);
});
