/**
 * 私有 HTTP API 适配器。
 *
 * 职责边界：
 *   - 组装 header / 表单 body / 签名（协议层，全部来自 core/protocol.ts）
 *   - 处理 ec 业务码、401、超时
 *   - token 过期时自动用配置里的凭证重登一次（只重登一次，避免死循环）
 *   - 把上游 JSON 交给 normalize 层（本文件不解释业务字段含义）
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Config } from "../config.js";
import { QianjiError } from "../core/errors.js";
import { zoneOffsetSeconds } from "../core/localtime.js";
import {
  COMMON_HEADERS,
  EC,
  HToken_ROUTES,
  PROTOCOL_IMPL_VERSION,
  ROUTES,
  SIGN_ALGO_VERSION,
  type RouteName,
} from "../core/protocol.js";
import { md5, signRequest } from "../core/sign.js";
import type {
  Asset,
  Book,
  Category,
  CurrencyRate,
  LoginResult,
  ProbeResult,
  SyncPullPage,
  SyncResult,
} from "../core/types.js";
import {
  expectData,
  isObject,
  normalizeAssets,
  normalizeBooks,
  normalizeCategories,
  normalizeCurrencyRates,
  normalizeSyncPage,
  normalizeSyncResult,
  parseUpstreamJson,
} from "../normalize.js";
import { buildChangePayload, buildDeletePayload } from "../write/payload.js";
import type { Credentials, QianjiPort } from "./qianji-port.js";

interface RequestOptions {
  retryPage?: boolean;
  /** 需要 utoken 的请求。 */
  auth: boolean;
  /** 允许在认证失效时自动重登一次。 */
  allowRelogin?: boolean;
  /**
   * 连接失败时是否允许换到同地区的备用线路（默认允许）。
   * **写请求必须传 false**：万一请求其实已经到达上游，换线重发可能重复记账。
   */
  allowRotate?: boolean;
}

export class HttpQianjiPort implements QianjiPort {
  readonly kind = "http" as const;

  private utoken = "";
  private userId = "";
  private userBooks: Book[] = [];
  private loginInFlight?: Promise<LoginResult>;
  /** 已登录身份，用于探测与状态展示。 */
  private loginIdentity?: { email: string; name: string };
  /** 登录响应里的用户设置（本位币、多币种开关），写路径折算要用。 */
  private userConfigs: { baseCurrency: string; multiCurrency: boolean } = {
    baseCurrency: "",
    multiCurrency: false,
  };
  private ratesCache?: { at: number; rates: CurrencyRate[] };
  private readonly devid: string;
  /** 同一 route 最近一次请求用的毫秒时间戳，用于单调递增。 */
  private readonly lastRequestMsByRoute = new Map<string, number>();
  /** 按优先级排列的线路；hostIndex 指向当前实际在用的一条。 */
  private readonly hosts: string[];
  private hostIndex = 0;
  private closed = false;

  constructor(private readonly cfg: Config) {
    // 设备 ID 由账号稳定派生：重启后不变，也不会被当成新设备反复出现在登录列表里。
    this.devid = md5(`qianji-mcp-server:${cfg.email}`);
    this.hosts = cfg.baseUrls.length > 0 ? [...cfg.baseUrls] : [cfg.baseUrl];
  }

  /** 当前线路的 base URL（自动回退后可能和配置里的首个不同）。 */
  get activeBaseUrl(): string {
    return this.hosts[this.hostIndex] ?? this.cfg.baseUrl;
  }

  isAuthenticated(): boolean {
    return this.utoken !== "";
  }

  get identity(): { email: string; name: string } | undefined {
    return this.loginIdentity;
  }

  async login(credentials?: Credentials): Promise<LoginResult> {
    if (this.utoken && !credentials) {
      return {
        userId: this.userId,
        userName: this.loginIdentity?.name ?? "",
        email: this.loginIdentity?.email ?? this.cfg.email,
        utoken: this.utoken,
        devid: this.devid,
        devname: this.cfg.devname,
        books: this.userBooks,
        vipType: 0,
        vipEnd: 0,
        baseCurrency: this.userConfigs.baseCurrency,
        multiCurrency: this.userConfigs.multiCurrency,
      };
    }
    this.loginInFlight ??= this.doLogin(credentials).finally(() => {
      this.loginInFlight = undefined;
    });
    return this.loginInFlight;
  }

  private async doLogin(credentials?: Credentials): Promise<LoginResult> {
    const email = credentials?.email ?? this.cfg.email;
    const pwdHash = credentials?.pwdHash ?? this.cfg.pwdHash;
    const body = await this.request("login", { v: email, pwd: pwdHash }, { auth: false, allowRelogin: false });
    const data = expectData(body, "account/login");
    const token = data["token"];
    const user = data["user"];
    if (typeof token !== "string" || token === "" || !isObject(user)) {
      throw new QianjiError({
        kind: "contract",
        message: "登录响应里没有 token / user",
        hint: "上游可能改版；先跑 qianji_probe 检查协议状态。",
        details: { keys: Object.keys(data) },
      });
    }
    this.utoken = token;
    this.userId = String(user["id"] ?? "");
    this.loginIdentity = { email, name: String(user["name"] ?? "") };
    const configs = isObject(data["userconfigs"]) ? data["userconfigs"] : undefined;
    this.userConfigs = {
      baseCurrency: configs ? String(configs["basecur"] ?? "") : "",
      multiCurrency: configs ? Number(configs["mcurrency"] ?? 0) === 1 : false,
    };
    const books = data["books"];
    this.userBooks = Array.isArray(books) ? normalizeBooksIfPossible(books) : [];
    return {
      userId: this.userId,
      userName: this.loginIdentity.name,
      email,
      utoken: token,
      devid: this.devid,
      devname: this.cfg.devname,
      books: this.userBooks,
      vipType: Number(user["viptype"] ?? 0),
      vipEnd: Number(user["vipend"] ?? 0),
      baseCurrency: this.userConfigs.baseCurrency,
      multiCurrency: this.userConfigs.multiCurrency,
    };
  }

  async bookList(): Promise<Book[]> {
    await this.login();
    const body = await this.request("bookList", { t: -1 }, { auth: true });
    const books = normalizeBooks(body);
    this.userBooks = books;
    return books;
  }

  async categoryList(bookId: string): Promise<Category[]> {
    await this.login();
    // 一次拿支出+收入两类分类，减少往返。
    const [expense, income] = await Promise.all([
      this.request("categoryList", { bookid: bookId, t: 0 }, { auth: true }),
      this.request("categoryList", { bookid: bookId, t: 1 }, { auth: true }),
    ]);
    const merged = [...normalizeCategories(expense, bookId), ...normalizeCategories(income, bookId)];
    const seen = new Set<number>();
    return merged.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
  }

  async assetList(bookId: string): Promise<Asset[]> {
    await this.login();
    const [normal, archived] = await Promise.all([
      this.request("assetList", { status: 0 }, { auth: true }),
      this.request("assetList", { status: 2 }, { auth: true }),
    ]);
    const out = normalizeAssets(normal, bookId);
    if (archived) out.push(...normalizeAssets(archived, bookId, true));
    return out;
  }

  async syncPull(input: Parameters<QianjiPort["syncPull"]>[0], options: { retryPage?: boolean } = {}): Promise<SyncPullPage> {
    await this.login();
    const params: Record<string, string> = {
      bookid: String(input.bookId),
      lasttimes: JSON.stringify(input.lastTimes),
      pageoffset: String(input.pageOffset),
    };
    // 官方 Windows 客户端首页就不传 pagesign（抓包证实）；只有服务端给了才回传。
    if (input.pageSign) params["pagesign"] = input.pageSign;
    const body = await this.request("syncPull", params, { auth: true, retryPage: options.retryPage });
    return normalizeSyncPage(body, input.bookId);
  }

  async billSync(params: { bills?: Array<Record<string, unknown>>; delIds?: string[] }): Promise<SyncResult> {
    await this.login();
    const hasDeletes = (params.delIds?.length ?? 0) > 0;
    const hasChanges = (params.bills?.length ?? 0) > 0;
    if (hasDeletes === hasChanges) {
      throw new QianjiError({
        kind: "config",
        message: "billSync 需要且只能给 bills 或 delIds 其中一种",
      });
    }
    const form = hasDeletes ? buildDeletePayload(params.delIds ?? []) : buildChangePayload(params.bills ?? []);
    // 写请求不换线：万一其实已经到达上游，换线重发可能重复记账。
    const body = await this.request("billSyncAll", form, { auth: true, allowRotate: false });
    return normalizeSyncResult(body);
  }

  async currencyList(): Promise<CurrencyRate[]> {
    await this.login();
    // 汇率一天只变一次（官方 pricetime 是当天零点），进程内缓存 10 分钟足够。
    if (this.ratesCache && Date.now() - this.ratesCache.at < 10 * 60_000) return this.ratesCache.rates;
    const body = await this.request("currencyList", {}, { auth: true });
    const rates = normalizeCurrencyRates(body);
    if (rates.length === 0) {
      throw new QianjiError({
        kind: "contract",
        message: "汇率表为空（currency/listv2 返回了空的 data）",
        hint: "上游可能改了响应结构；跨币种折算会因此不可用。",
      });
    }
    this.ratesCache = { at: Date.now(), rates };
    return rates;
  }

  async probe(options: { withCredentials?: boolean } = {}): Promise<ProbeResult> {
    const notes: string[] = [];
    const startedAt = Date.now();
    try {
      // 无凭证探测：发一个「形状合法但一定登录失败」的登录请求。
      // 拿到 ec=8888（账号密码不匹配）= DNS/TLS/路由/签名全对，只是凭证假；
      // 拿到 400404 = 签名算法变了；拿到 9002 = 请求参数/版本头形状不对；
      // 拿到 HTML/404 = base URL 或路径变了。
      const body = await this.request(
        "login",
        { v: "probe@qianji-mcp-server.invalid", pwd: "0".repeat(32) },
        { auth: false, allowRelogin: false },
      );
      notes.push("未预期：空凭证登录返回了 200，上游行为可能变了");
      return {
        ok: false,
        baseUrl: this.activeBaseUrl,
        protocolImplVersion: PROTOCOL_IMPL_VERSION,
        signAlgoVersion: SIGN_ALGO_VERSION,
        latencyMs: Date.now() - startedAt,
        upstreamEc: Number((body as { ec?: unknown }).ec ?? 0),
        notes,
      };
    } catch (e) {
      const latencyMs = Date.now() - startedAt;
      if (e instanceof QianjiError) {
        if (e.kind === "signature" || e.kind === "contract") {
          notes.push(e.message);
          return {
            ok: false,
            baseUrl: this.activeBaseUrl,
            protocolImplVersion: PROTOCOL_IMPL_VERSION,
            signAlgoVersion: SIGN_ALGO_VERSION,
            latencyMs,
            notes,
          };
        }
        if (e.kind === "auth") {
          // 认证类业务错误码 = 协议通路正常，只是凭证不匹配（空凭证本来就该失败）。
          notes.push(`上游返回业务错误码 ${String(e.code)}，说明协议通路正常。`);
          if (options.withCredentials) {
            try {
              const result = await this.login();
              notes.push(`登录成功：${result.userName || result.email}（uid ${result.userId}）`);
              return {
                ok: true,
                baseUrl: this.activeBaseUrl,
                protocolImplVersion: PROTOCOL_IMPL_VERSION,
                signAlgoVersion: SIGN_ALGO_VERSION,
                latencyMs,
                upstreamEc: Number(e.code),
                route: "account/login",
                notes,
              };
            } catch (loginErr) {
              notes.push(`带凭证登录失败：${(loginErr as Error).message}`);
              return {
                ok: false, protocolReachable: true, loginStatus: "failed",
                baseUrl: this.activeBaseUrl,
                protocolImplVersion: PROTOCOL_IMPL_VERSION,
                signAlgoVersion: SIGN_ALGO_VERSION,
                latencyMs,
                notes,
              };
            }
          }
          return {
            ok: true,
            baseUrl: this.activeBaseUrl,
            protocolImplVersion: PROTOCOL_IMPL_VERSION,
            signAlgoVersion: SIGN_ALGO_VERSION,
            latencyMs,
            upstreamEc: Number(e.code),
            route: "account/login",
            notes,
          };
        }
        notes.push(`${e.kind}: ${e.message}`);
        return {
          ok: false,
          baseUrl: this.activeBaseUrl,
          protocolImplVersion: PROTOCOL_IMPL_VERSION,
          signAlgoVersion: SIGN_ALGO_VERSION,
          latencyMs,
          notes,
        };
      }
      notes.push(String(e));
      return {
        ok: false,
        baseUrl: this.activeBaseUrl,
        protocolImplVersion: PROTOCOL_IMPL_VERSION,
        signAlgoVersion: SIGN_ALGO_VERSION,
        latencyMs,
        notes,
      };
    }
  }

  dispose(): void {
    this.closed = true;
  }

  // ------------------------------------------------------------------ 内部

  private async request(route: RouteName, params: Record<string, string | number>, opts: RequestOptions): Promise<unknown> {
    const allowRotate = opts.allowRotate !== false && this.hosts.length > 1;
    // 一页最多三次网络尝试，同地区换线也消耗同一个预算。
    const maxAttempts = opts.retryPage ? 3 : allowRotate ? this.hosts.length : 1;
    let reloginsLeft = opts.auth && opts.allowRelogin !== false ? 1 : 0;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await this.requestOnce(route, params, opts);
      } catch (e) {
        if (e instanceof QianjiError && e.kind === "auth" && reloginsLeft > 0) {
          reloginsLeft -= 1;
          this.utoken = "";
          await this.login();
          if (opts.retryPage) attempt--; // 拉页时一次明确的认证拒绝单独计数
          continue;
        }
        lastError = e;
        const retryable = e instanceof QianjiError && (e.kind === "upstream" || e.kind === "timeout");
        if (!retryable || attempt === maxAttempts - 1) throw e;
        if (opts.retryPage) {
          const status = e.details?.httpStatus;
          if (e.kind !== "timeout" && e.code !== "network" &&
              !(typeof status === "number" && (status === 408 || status === 429 || status >= 500))) throw e;
          await delay(150 * 2 ** attempt + Math.random() * 100);
        } else if (!allowRotate) throw e;
        // 换到同地区的下一条线路；读请求重发是安全的，写请求不会走到这里。
        if (allowRotate) this.hostIndex = (this.hostIndex + 1) % this.hosts.length;
      }
    }
    throw lastError instanceof Error ? lastError : new QianjiError({ kind: "upstream", message: "请求失败" });
  }

  private async requestOnce(
    route: RouteName,
    params: Record<string, string | number>,
    opts: RequestOptions,
  ): Promise<unknown> {
    if (this.closed) {
      throw new QianjiError({ kind: "config", message: "port 已关闭" });
    }
    const [ctrl, act] = ROUTES[route];
    const sign = signRequest(ctrl, act, this.cfg.profile, { epochMs: this.nextEpochMs(ctrl, act) });

    const headers: Record<string, string> = {
      ctrl,
      act,
      utoken: opts.auth ? this.utoken : "",
      tok: sign.tok,
      reqidv2: sign.reqidv2,
      mk: this.cfg.profile.mk,
      vsn: this.cfg.profile.vsn,
      vs: this.cfg.profile.vs,
      osvs: this.cfg.profile.osvs,
      pkg: this.cfg.profile.pkg ?? COMMON_HEADERS.pkg,
      os: this.cfg.profile.os ?? COMMON_HEADERS.os,
      devid: this.devid,
      devname: this.cfg.devname,
      devbrand: this.cfg.profile.devbrand ?? "MCP",
      clang: COMMON_HEADERS.clang,
      cregion: COMMON_HEADERS.cregion,
      timezoneoffset: String(zoneOffsetSeconds(undefined, this.cfg.timeZone)),
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    };
    if (this.cfg.profile.userAgent) headers["user-agent"] = this.cfg.profile.userAgent;
    if (HToken_ROUTES.has(route)) headers["htoken"] = "1";

    const payload: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) payload[k] = String(v);
    if (opts.auth && this.userId) {
      payload["uid"] ??= this.userId;
      payload["fr"] ??= this.userId;
    }

    const url = `${this.activeBaseUrl.replace(/\/+$/, "")}/${ctrl}/${act}`;
    const startedAt = Date.now();
    let status = 0;
    let text = "";
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: new URLSearchParams(payload).toString(),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
      status = res.status;
      text = await res.text();

      if (status === 401 || status === 403) {
        throw new QianjiError({
          kind: "auth",
          code: status,
          message: opts.auth ? "utoken 失效（上游返回 401/403）" : "登录被拒绝（上游返回 401/403）",
          hint: opts.auth ? "MCP 会尝试用配置里的凭证重登一次；若仍失败请检查 QIANJI_PWD_HASH。" : "检查账号密码。",
        });
      }
      if (status < 200 || status >= 300) {
        throw new QianjiError({
          kind: "upstream",
          code: status,
          message: `上游 HTTP ${status}（${route}）`,
          hint: "可能是上游故障或线路被墙；可换 QIANJI_BASE_URL 到备用线路。",
          details: { httpStatus: status, body: text.slice(0, 300) },
        });
      }
    } catch (e) {
      if (e instanceof QianjiError) throw e;
      const err = e as Error & { name?: string };
      const isTimeout = err.name === "TimeoutError" || err.name === "AbortError";
      throw new QianjiError({
        kind: isTimeout ? "timeout" : "upstream",
        code: isTimeout ? "timeout" : "network",
        message: isTimeout ? `请求超时（${this.cfg.timeoutMs}ms）：${ctrl}/${act}` : `网络错误：${ctrl}/${act}: ${err.message}`,
        hint: "检查网络/代理；也可换 QIANJI_BASE_URL 到备用线路。",
      });
    } finally {
      this.trace({ route, ctrl, act, status, latencyMs: Date.now() - startedAt, reqidv2: sign.reqidv2, host: this.activeBaseUrl });
    }

    let body: unknown;
    try {
      body = parseUpstreamJson(text);
    } catch (e) {
      throw new QianjiError({
        kind: "contract",
        message: `上游返回非 JSON（${ctrl}/${act}）`,
        hint: "base URL 可能指到了错误的服务，或用错了线路。",
        details: { sample: text.slice(0, 300) },
      });
    }
    if (!isObject(body)) {
      throw new QianjiError({ kind: "contract", message: "上游响应信封不是对象", details: { sample: text.slice(0, 300) } });
    }

    const ec = Number(body["ec"] ?? -1);
    if (ec === EC.OK) return body;

    const em = extractMessage(body["em"]);
    if (ec === EC.SIGNATURE_MISMATCH) {
      throw new QianjiError({
        kind: "signature",
        code: ec,
        message: `上游拒绝了签名：${em}`,
        hint: "签名算法或客户端画像可能变了；切换 QIANJI_CLIENT_PROFILE 试另一个画像，或重新抓包核对 core/sign.ts。",
      });
    }
    if (ec === EC.AUTH || /utoken|token|登录|密码|过期|不匹配/i.test(em)) {
      throw new QianjiError({
        kind: "auth",
        code: ec,
        message: `认证失败：${em || "(无错误文本)"}`,
        hint: "检查 QIANJI_EMAIL / QIANJI_PWD_HASH 是否匹配。",
      });
    }
    throw new QianjiError({
      kind: "upstream",
      code: ec,
      message: `上游业务错误 ${ec}：${em}`,
      details: { route },
    });
  }

  /** 同一 route 同一毫秒重复请求时，把时间戳 +1，避免服务端按 reqidv2 判重。 */
  private nextEpochMs(ctrl: string, act: string): number {
    const key = `${ctrl}/${act}`;
    const now = Date.now();
    const prev = this.lastRequestMsByRoute.get(key) ?? now - 1;
    const ms = Math.max(now, prev + 1);
    this.lastRequestMsByRoute.set(key, ms);
    return ms;
  }

  private trace(entry: Record<string, unknown>): void {
    if (!this.cfg.traceFile) return;
    try {
      mkdirSync(dirname(this.cfg.traceFile), { recursive: true });
      appendFileSync(this.cfg.traceFile, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, "utf8");
    } catch {
      // 追踪是辅助功能，失败不能影响主流程
    }
  }
}

/** em 可能是纯文本，也可能是 JSON 字符串 {"msg":"..."}。 */
function extractMessage(em: unknown): string {
  if (typeof em !== "string") return em === undefined || em === null ? "" : String(em);
  const trimmed = em.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isObject(parsed) && typeof parsed["msg"] === "string") return parsed["msg"];
    } catch {
      /* 不是合法 JSON 就按原文返回 */
    }
  }
  return em;
}

function normalizeBooksIfPossible(list: unknown[]): Book[] {
  try {
    // 登录响应里的 books 是 {bookid, name} 数组，形状与 /book/list 相近但可能少字段。
    return normalizeBooks({ ec: 200, data: { list } });
  } catch {
    return [];
  }
}


