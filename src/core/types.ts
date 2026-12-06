/** 领域模型。与上游字段解耦：上游改名只改 normalize.ts。 */

export interface Book {
  /** 账本 id，可能是 19 位 int64，**必须**当字符串处理。 */
  id: string;
  name: string;
  /** 币种，上游可能没有，缺省人民币。 */
  currency: string;
  raw?: Record<string, unknown>;
}

export interface Category {
  id: number;
  bookId: string;
  name: string;
  parentId: number | null;
  /** 0=支出分类, 1=收入分类 */
  type: 0 | 1;
  icon?: string;
  hidden?: boolean;
  raw?: Record<string, unknown>;
}

export interface Asset {
  id: number;
  bookId: string;
  name: string;
  /**
   * 资产大类（上游 assets.raw.type；与钱迹 App「添加资产」页面的分组一一对应）：
   * 1 = 资金账户、2 = 信用账户（含无卡信用账户）、3 = 充值账户、4 = 投资理财、5 = 社会保障账户。
   *
   * 判断账户能否接收信用还款使用资产大类。
   * 只看 `type`，不要用 `stype`：stype 是小类，含义未确认（样本里出现过 1x / 21 / 32 / 300 / 41），
   * 不要按 stype 做业务判断，也不要给它编含义。
   */
  type?: number;
  /** 余额（分）。上游字段含义未完全确认，M0 只透传不解释。 */
  balanceCents?: number;
  raw?: Record<string, unknown>;
}

export interface Bill {
  /** 上游 id，19 位整数，**必须**全程当字符串处理。 */
  id: string;
  /** 账本 id，可能是 19 位 int64，**必须**当字符串处理。 */
  bookId: string;
  /** 账单类型，见 core/protocol.ts BILL_TYPE。 */
  type: number;
  /** 金额（分）。上游是元（浮点），这里立刻转成整数分，避免浮点误差。 */
  moneyCents: number;
  cateId: number;
  assetId: number;
  /** Unix 秒。 */
  time: number;
  createdAt?: number;
  updatedAt?: number;
  remark: string;
  status: number;
  /** 原始上游对象，仅存库，不返回给模型。 */
  raw?: Record<string, unknown>;
}

export interface SyncPullInput {
  bookId: string;
  /** 每本书的同步水位线：{ "<bookId>": <unix秒> } */
  lastTimes: Record<string, number>;
  pageOffset: number;
  pageSign: string;
}

export interface SyncPullPage {
  bookId: string;
  bills: Bill[];
  /** 同步流里夹带的分类变更（上游把分类也走同一条 diff 流）。 */
  categories: Category[];
  /** 已删除的账单 id。 */
  deletedBillIds: string[];
  /** 还有下一页吗。 */
  hasMore: boolean;
  /** 下一页的 offset。 */
  nextOffset: number;
  /** 下一页的 pagesign；空串表示没有更多页。 */
  nextPageSign: string;
  /** 上游返回的水位线，用于推进 lasttimes。 */
  serverLastTimes?: Record<string, number>;
  /** changes 里不是账单也不是分类的条目数量（协议变更预警指标）。 */
  unknownChangeCount: number;
  raw: unknown;
}

export interface LoginResult {
  userId: string;
  userName: string;
  email: string;
  utoken: string;
  devid: string;
  devname: string;
  books: Book[];
  vipType: number;
  vipEnd: number;
  /** 本位币（`data.userconfigs.basecur`），例如 "JPY"。拿不到时是空串。 */
  baseCurrency: string;
  /** 多币种开关（`data.userconfigs.mcurrency`）。 */
  multiCurrency: boolean;
}

/** `currency/listv2` 的一项。 */
export interface CurrencyRate {
  symbol: string;
  name: string;
  /** 兑 CNY 的汇率（CNY = 1，JPY ≈ 0.042165）。 */
  basePrice: number;
  /** 汇率快照时间（Unix 秒）。 */
  priceTime: number;
}

/** `bill/syncall` 的响应语义（data.sync_result.bill）。 */
export interface SyncResult {
  newIds: string[];
  updateIds: string[];
  delIds: string[];
  changeTotal: number;
  hasFailed: boolean;
  raw: Record<string, unknown>;
}

export type WriteKind = "record_receipt" | "add_bill" | "add_transfer" | "update_bill" | "delete_bill";

/**
 * 写操作回执：
 *   - applied：上游明确受理；
 *   - already_applied：同一个 requestId 之前已经成功过，没有重复发送；
 *   - unknown：发出去但没拿到确定答复（超时/断网/5xx），**不要自动重发**；
 *   - failed：上游明确拒绝（has_failed 且未确认目标 id）。
 */
export type WriteStatus = "applied" | "already_applied" | "unknown" | "failed";

export interface BillSummary {
  type?: "transfer" | "credit_repayment";
  fromAccountId?: string;
  fromAccount?: string;
  toAccountId?: string;
  amount: number;
  currency: string;
  occurredAt: string;
  remark: string;
  accountId?: string;
  account?: string;
  categoryId?: string;
  category?: string;
  toAccount?: string;
  toAmount?: number;
  toCurrency?: string;
}

export interface WriteReceipt {
  requestId: string;
  kind: WriteKind;
  status: WriteStatus;
  /** 这次操作的账单 id（新增时是新生成的，删除时是被删的 id）。 */
  billId: string;
  createdAt: number;
  serverAck?: SyncResult;
  bill?: BillSummary;
  changedFields?: string[];
  /** 写后回读的核对结果。 */
  verified?: { found: boolean; mismatches: string[] };
  /** 人话补充（例如 unknown 时该做什么）。 */
  message?: string;
}

export interface ProbeResult {
  protocolReachable?: boolean;
  loginStatus?: "verified" | "failed" | "unchecked";
  ok: boolean;
  baseUrl: string;
  protocolImplVersion: string;
  signAlgoVersion: string;
  latencyMs?: number;
  upstreamEc?: number;
  upstreamEm?: string;
  /** 探测时用到的上游 ctrl/act。 */
  route?: string;
  notes?: string[];
}

/** 工具统一返回形状。 */
export type ToolOk<T> = { ok: true; data: T };
export interface ToolErr {
  ok: false;
  error: ReturnType<import("./errors.js").QianjiError["toJSON"]>;
}
export type ToolResult<T> = ToolOk<T> | ToolErr;
