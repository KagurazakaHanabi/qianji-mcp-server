/** 运行时配置。全部来自环境变量，不从命令行参数读密码（避免进 shell history / 进程列表）。 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { QianjiError } from "./core/errors.js";
import {
  DEFAULT_BASE_URL,
  DEFAULT_LINE,
  DEFAULT_PROFILE_ID,
  DEFAULT_REGION,
  CLIENT_PROFILES,
  HOST_BY_LINE,
  linesForRegion,
  type ClientProfile,
  type LineName,
  type Region,
} from "./core/protocol.js";
import { hashPassword, isMd5Hash } from "./core/sign.js";
import { isValidTimeZone } from "./core/localtime.js";

export interface Config {
  toolProfile?: "full" | "daily";
  email: string;
  /** 密码的 32 位小写 MD5。不存库、不写日志。 */
  pwdHash: string;
  /** 当前线路的 base URL（= baseUrls[0]）。 */
  baseUrl: string;
  /**
   * 按优先级排列的 base URL。第一个是当前线路，其余是同地区的备用线，
   * 只在**读请求**连接失败时自动回退（写请求绝不静默换线）。
   */
  baseUrls: string[];
  /** 官方客户端「地区」设置。 */
  region: Region;
  /** 官方客户端「网络线路」设置。 */
  line: LineName;
  /** 是否允许读请求自动换备用线路。 */
  lineFallback: boolean;
  /**
   * 可选：覆盖「本地时区」，默认不设 = 用系统时区。
   * 主要给部署机时区与记账人时区不一致的场景（例如 VPS 跑 UTC）。
   */
  timeZone?: string;
  dbPath: string;
  /** 默认账本 id，-1 表示默认账本。 */
  defaultBookId: string;
  timeoutMs: number;
  /** 上游设备名，会显示在钱迹「登录设备」列表里，便于用户识别和踢下线。 */
  devname: string;
  profile: ClientProfile;
  /** 可选：备注风格配置（JSON），不存在则用内置默认风格。 */
  remarkStylePath?: string;
  /** 可选：把上游请求/响应落成 JSONL 便于排障。 */
  traceFile?: string;
}

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

function resolvePath(p: string): string {
  return isAbsolute(p) ? p : resolve(process.cwd(), p);
}

/** 解析「地区」：默认中国大陆，与官方客户端默认一致。 */
function parseRegion(raw: string | undefined): Region {
  const v = (raw ?? DEFAULT_REGION).toLowerCase();
  const map: Record<string, Region> = {
    cn: "cn",
    china: "cn",
    mainland: "cn",
    "中国大陆": "cn",
    overseas: "overseas",
    global: "overseas",
    intl: "overseas",
    "非中国大陆": "overseas",
  };
  const region = map[v];
  if (!region) {
    throw new QianjiError({
      kind: "config",
      message: `QIANJI_REGION 取值未知: ${raw}`,
      hint: "可选 cn（中国大陆）或 overseas（非中国大陆）。对应官方客户端的「地区」设置。",
    });
  }
  return region;
}

/** 解析「网络线路」：默认跟随地区的首选线路；跨地区取值直接报错，而不是悄悄连错的服务器。 */
function parseLine(raw: string | undefined, region: Region): LineName {
  const allowed = linesForRegion(region);
  const v = (raw ?? allowed[0] ?? DEFAULT_LINE).toLowerCase();
  if (!(allowed as string[]).includes(v)) {
    throw new QianjiError({
      kind: "config",
      message: `QIANJI_LINE=${raw} 与 QIANJI_REGION=${region} 不匹配`,
      hint: `该地区可选线路：${allowed.join("、")}。`,
    });
  }
  return v as LineName;
}

/** 解析可选时区覆盖：必须是合法 IANA 名（如 Asia/Tokyo）；不设就用系统时区。 */
function parseTimeZone(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!isValidTimeZone(raw)) {
    throw new QianjiError({
      kind: "config",
      message: `QIANJI_TZ 不是合法的 IANA 时区: ${raw}`,
      hint: "例如 Asia/Tokyo、Europe/Berlin、America/New_York；也可以不设，默认用系统时区。",
    });
  }
  return raw;
}

/** 线路 → base URL 列表：选中线路优先，其余同地区线路在后（仅读请求会用）。 */
function resolveBaseUrls(region: Region, line: LineName, explicit: string | undefined, allowFallback: boolean): string[] {
  if (explicit) return [explicit.replace(/\/+$/, "")];
  const candidates = [line, ...linesForRegion(region).filter((l) => l !== line)];
  const picked = allowFallback ? candidates : candidates.slice(0, 1);
  return picked.map((l) => HOST_BY_LINE[l]);
}

export function loadConfig(): Config {
  const email = env("QIANJI_EMAIL");
  const pwdHashRaw = env("QIANJI_PWD_HASH");
  const password = env("QIANJI_PASSWORD");

  if (!email) {
    throw new QianjiError({
      kind: "config",
      message: "缺少环境变量 QIANJI_EMAIL",
      hint: "在 MCP 客户端配置里设置 QIANJI_EMAIL / QIANJI_PWD_HASH，参考 .env.example。",
    });
  }

  let pwdHash: string;
  if (pwdHashRaw) {
    if (!isMd5Hash(pwdHashRaw.toLowerCase())) {
      throw new QianjiError({
        kind: "config",
        message: "QIANJI_PWD_HASH 必须是 32 位十六进制 MD5，不是明文密码",
        hint: "node -e \"console.log(require('node:crypto').createHash('md5').update('你的密码').digest('hex'))\"",
      });
    }
    pwdHash = pwdHashRaw.toLowerCase();
  } else if (password) {
    // 明文密码只在内存里转一次 MD5，不落盘、不日志。
    pwdHash = hashFn(password);
  } else {
    throw new QianjiError({
      kind: "config",
      message: "缺少凭证：设置 QIANJI_PWD_HASH（推荐）或 QIANJI_PASSWORD",
      hint: "推荐用 pwd_hash，这样配置文件里不会出现明文密码。",
    });
  }

  const profileId = env("QIANJI_CLIENT_PROFILE") ?? DEFAULT_PROFILE_ID;
  const profile = CLIENT_PROFILES[profileId];
  if (!profile) {
    throw new QianjiError({
      kind: "config",
      message: `QIANJI_CLIENT_PROFILE 取值未知: ${profileId}`,
      hint: `可选值: ${Object.keys(CLIENT_PROFILES).join(", ")}`,
    });
  }

  const dbPath = env("QIANJI_DB") ?? defaultDbPath();
  const timeout = Number(env("QIANJI_TIMEOUT_MS") ?? "30000");
  const bookId = env("QIANJI_BOOK_ID") ?? "-1";
  if (!/^(?:-1|[1-9]\d*)$/.test(bookId)) {
    throw new QianjiError({ kind: "config", message: "QIANJI_BOOK_ID 应为账本 ID 的数字字符串或 -1。" });
  }

  const region = parseRegion(env("QIANJI_REGION"));
  const line = parseLine(env("QIANJI_LINE"), region);
  const lineFallback = env("QIANJI_LINE_FALLBACK") !== "0";
  const baseUrls = resolveBaseUrls(region, line, env("QIANJI_BASE_URL"), lineFallback);
  const timeZone = parseTimeZone(env("QIANJI_TZ"));

  const toolProfile = env("QIANJI_TOOL_PROFILE") ?? "full";
  if (toolProfile !== "full" && toolProfile !== "daily") throw new QianjiError({kind:"config", message:"QIANJI_TOOL_PROFILE 应为 full 或 daily。"});

  return {
    toolProfile, email,
    pwdHash,
    baseUrl: baseUrls[0] ?? HOST_BY_LINE[DEFAULT_LINE],
    baseUrls,
    region,
    line,
    lineFallback,
    ...(timeZone === undefined ? {} : { timeZone }),
    dbPath: resolvePath(dbPath),
    defaultBookId: bookId,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
    devname: env("QIANJI_DEVNAME") ?? "qianji-mcp-server",
    profile,
    ...(env("QIANJI_REMARK_STYLE") ? { remarkStylePath: resolvePath(env("QIANJI_REMARK_STYLE")!) } : {}),
    ...(env("QIANJI_TRACE_FILE") ? { traceFile: resolvePath(env("QIANJI_TRACE_FILE")!) } : {}),
  };
}

function defaultDbPath(): string {
  // 优先放在项目 ./data 下（已被 .gitignore 忽略），退到用户目录。
  const local = join(process.cwd(), "data", "qianji.db");
  try {
    return local;
  } catch {
    return join(homedir(), ".qianji-mcp-server", "qianji.db");
  }
}

function hashFn(s: string): string {
  return hashPassword(s);
}

/** 只要「能跑」的配置（不要求凭证），用于 status/probe 之类只读诊断。 */
export function loadPartialConfig(): Partial<Config> & {
  profile: ClientProfile;
  baseUrl: string;
  baseUrls: string[];
  region: Region;
  line: LineName;
  timeZone?: string;
  timeoutMs: number;
} {
  const profileId = env("QIANJI_CLIENT_PROFILE") ?? DEFAULT_PROFILE_ID;
  const profile = CLIENT_PROFILES[profileId] ?? CLIENT_PROFILES[DEFAULT_PROFILE_ID]!;
  const timeout = Number(env("QIANJI_TIMEOUT_MS") ?? "30000");
  const region = parseRegion(env("QIANJI_REGION"));
  const line = parseLine(env("QIANJI_LINE"), region);
  const baseUrls = resolveBaseUrls(region, line, env("QIANJI_BASE_URL"), env("QIANJI_LINE_FALLBACK") !== "0");
  const timeZone = parseTimeZone(env("QIANJI_TZ"));
  return {
    profile,
    baseUrl: baseUrls[0] ?? DEFAULT_BASE_URL,
    baseUrls,
    region,
    line,
    ...(timeZone === undefined ? {} : { timeZone }),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
  };
}
