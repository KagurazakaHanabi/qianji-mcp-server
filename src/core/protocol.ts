/**
 * 钱迹私有 HTTP 协议的常量。
 *
 * 这里是**唯一**允许出现「逆向所得魔数」的地方。上游客户端升级、字段改名、
 * 签名算法变化时，只需要改这个文件 + sign.ts，其余代码不动。
 *
 * 协议来源：交叉比对两个公开第三方实现（ljq29/MCP_qianji 与
 * fangzhengjin/qianji-mcp）后自行实现，未复制其代码。
 *
 * 两个实现在一处不一致，因此下面做成「客户端画像」可切换：
 *   - tok 算法：两边完全一致（互相验证通过）。
 *   - reqidv2 生成方式：4.3.7 那版用随机 uuid 的 MD5；4.5.1b3 那版用
 *     md5(pkg + (ms + vs + 9081127) + ctrl + act + 固定盐)。
 *
 * 2026-11-04 用官方 Windows 客户端（4.5.11 build 1582，Flutter）做了交叉验证：
 *   - tok 公式在 4.5.11 上逐字节吻合（两个线上样本）；
 *   - 4.5.1b3 的 derived 公式在 4.5.11 上跑不出来 → Windows 版用随机 nonce；
 *   - fltwin 画像（mk=fltwin / pkg=com.litangtech.qianji.fltwin / os=7 /
 *     vsn=4.5.11 / vs=1582）能被服务端接受签名（ec=8888 = 只是密码不对）。
 */

export const PROTOCOL_IMPL_VERSION = "2026.11.1";

export const SIGN_ALGO_VERSION = "md5-reqidv2+tok-v1";

export const DEFAULT_BASE_URL = "https://api.qianjiapp.com";

/** 官方备用线路。默认只做「读请求」的自动回退，写请求不会静默换线（避免重复记账）。 */
export const KNOWN_BASE_URLS = [
  "https://api.qianjiapp.com",
  "https://qianji.xxoojoke.com",
  "https://qianjiga.litangkj.com",
] as const;

/**
 * 官方桌面客户端的「地区 / 网络线路」设置（设置 → 网络）。
 *
 * 抓包与 App 本地 `shared_preferences.json` 交叉确认了这三条线的实际含义：
 *   - 地区=中国大陆：线路可选 `client-api`（默认，api.qianjiapp.com）
 *     或 `client-qianji`（qianji.xxoojoke.com）；
 *   - 地区=非中国大陆：只有 `client-qianjiga`（qianjiga.litangkj.com）。
 * 证据：prefs 里 `flutter.select_api_host2` / `flutter.overseasselect_api_host2`，
 * 以及 `upkit.qianji.app/qj.json` 的 `apiHost` / `overseasHost` 数组。
 */
export type Region = "cn" | "overseas";
export type LineName = "client-api" | "client-qianji" | "client-qianjiga";

export const HOST_BY_LINE: Record<LineName, string> = {
  "client-api": "https://api.qianjiapp.com",
  "client-qianji": "https://qianji.xxoojoke.com",
  "client-qianjiga": "https://qianjiga.litangkj.com",
};

export const DEFAULT_REGION: Region = "cn";
export const DEFAULT_LINE: LineName = "client-api";

/** 某个地区下可选的线路，按客户端默认顺序排列。 */
export function linesForRegion(region: Region): LineName[] {
  return region === "overseas" ? ["client-qianjiga"] : ["client-api", "client-qianji"];
}

export type ReqIdStrategy = "derived" | "uuid";

export interface ClientProfile {
  id: string;
  /** header mk：正式版 qianji，测试通道 beta，Windows 桌面版 fltwin。 */
  mk: string;
  /** 客户端版本名，形如 4.5.1b3。 */
  vsn: string;
  /** 客户端 versionCode，同时也是 reqidv2 派生算法的一个输入。 */
  vs: string;
  osvs: string;
  reqidStrategy: ReqIdStrategy;
  /** derived 策略的固定盐。 */
  reqidSecret?: string;
  /** derived 策略的时间戳偏移量（官方客户端把它当成混淆项）。 */
  reqidMsShift?: number;
  /** header pkg，默认 COMMON_HEADERS.pkg。Windows 桌面版是 com.litangtech.qianji.fltwin。 */
  pkg?: string;
  /** header os（平台编号），默认 COMMON_HEADERS.os。Windows 桌面版是 7。 */
  os?: string;
  /** header devbrand，默认 "MCP"。 */
  devbrand?: string;
  /** 显式 User-Agent；不填则用 fetch 的默认值。 */
  userAgent?: string;
}

export const CLIENT_PROFILES: Record<string, ClientProfile> = {
  /**
   * 官方 Windows 桌面版（Flutter）的画像。2026-11-04 从 4.5.11 build 1582 的
   * 真实抓包逐字段抄下来的，只保留与本项目行为相关的部分：
   *   - timezoneoffset 是客户端动态算的（-new Date().getTimezoneOffset()*60），
   *     这里不写死，沿用 http-adapter 的动态计算；
   *   - osvs 是「设备系统名 + 内部版本」，原始 header 里就是 URL 编码过的，
   *     这里原样保留，不要 decode（服务端看到的就是这串百分号编码）。
   */
  fltwin: {
    id: "fltwin",
    mk: "fltwin",
    vsn: "4.5.11",
    vs: "1582",
    osvs: "%22Windows%2010%20Home%20China%22%2010.0%20(Build%2019045)",
    reqidStrategy: "uuid",
    pkg: "com.litangtech.qianji.fltwin",
    os: "7",
    devbrand: "Windows",
    userAgent: "Dart/3.11 (dart:io)",
  },
  "4.5.1b3": {
    id: "4.5.1b3",
    mk: "beta",
    vsn: "4.5.1b3",
    vs: "1207",
    osvs: "36",
    reqidStrategy: "derived",
    reqidSecret: "free20170908&x_*1127",
    reqidMsShift: 9_081_127,
  },
  "4.3.7": {
    id: "4.3.7",
    mk: "qianji",
    vsn: "4.3.7",
    vs: "1170",
    osvs: "36",
    reqidStrategy: "uuid",
  },
};

/**
 * 默认画像。
 *
 * 2026-11-04 对线上 `account/login` 做了两轮实测（每次都用「形状合法的假凭证」，
 * 只看服务端是签名被拒还是只是密码不对）：
 *   - 4.3.7（Android，reqidv2 = md5(uuid4)）→ ec=8888 → 签名被接受；
 *   - 4.5.1b3（Android beta，derived reqidv2）→ ec=400404 verify failed → 被拒；
 *   - fltwin（Windows 4.5.11，reqidv2 = md5(uuid4)）→ ec=8888 → 签名被接受。
 *
 * 我们跑在桌面上、也没有 Android 端的任何特征，所以默认跟随官方 Windows 画像；
 * 4.3.7 保留为降级开关（QIANJI_CLIENT_PROFILE=4.3.7），4.5.1b3 仅作对照。
 */
export const DEFAULT_PROFILE_ID = "fltwin";

/** 所有请求共用的固定头，与画像无关的部分。 */
export const COMMON_HEADERS = {
  pkg: "com.mutangtech.qianji",
  os: "1",
  clang: "zh",
  cregion: "CN",
} as const;

/** 上游业务错误码（响应体 ec 字段）。 */
export const EC = {
  OK: 200,
  SIGNATURE_MISMATCH: 400404,
  /** 两个实现都把它归为认证类；登录密码错误也返回 8888。具体含义以 em 文本为准。 */
  AUTH: 8888,
} as const;

/** ctrl / act 组合。key 是语义名，值是上游路径的两段。 */
export const ROUTES = {
  login: ["account", "login"],
  logout: ["account", "logout"],
  clientInit: ["client", "init"],
  bookList: ["book", "list"],
  categoryList: ["category", "listv2"],
  assetList: ["asset", "list"],
  syncPull: ["syncv2", "pull"],
  /** 新增/编辑/删除账单共用这一条路由（2026-11-04 抓包确认）。 */
  billSyncAll: ["bill", "syncall"],
  /** 汇率表（155 种货币，baseprice 是兑 CNY 的汇率）。 */
  currencyList: ["currency", "listv2"],
} as const satisfies Record<string, readonly [string, string]>;

export type RouteName = keyof typeof ROUTES;

/** 需要额外带 htoken: 1 的接口（上游用来区分同步通道）。 */
export const HToken_ROUTES: ReadonlySet<RouteName> = new Set(["syncPull"]);

/** 账单类型（上游 type 字段）。 */
export const BILL_TYPE = {
  EXPENSE: 0,
  INCOME: 1,
  TRANSFER: 2,
  CREDIT_REPAYMENT: 3,
  REIMBURSE_EXPENSE: 5,
  DEBT_INTEREST_IN: 10,
  LOAN_INTEREST_OUT: 11,
  REFUND: 20,
} as const;

export function isCreditAccount(type: number | undefined): boolean | null {
  return type === undefined ? null : type === 2;
}

export const BILL_STATUS = {
  DELETED: 0,
  NORMAL: 1,
  NOT_SYNCED: 2,
} as const;

/** 参与「收支统计」的账单类型：只认纯支出/纯收入。 */
export const STAT_TYPES = {
  EXPENSE: [BILL_TYPE.EXPENSE] as readonly number[],
  INCOME: [BILL_TYPE.INCOME] as readonly number[],
};

export const BOOK_DEFAULT = "-1";
export const ASSET_NONE = -1;
