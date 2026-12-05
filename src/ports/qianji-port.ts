/** 与钱迹耦合的唯一边界。换通道（私有 API / URL scheme / 离线夹具）只换实现。 */
import type {
  Asset,
  Book,
  Category,
  CurrencyRate,
  LoginResult,
  ProbeResult,
  SyncPullInput,
  SyncPullPage,
  SyncResult,
} from "../core/types.js";

export interface Credentials {
  email: string;
  pwdHash: string;
}

export interface QianjiPort {
  readonly kind: "http" | "fixture" | "scheme";

  /** 登录；不传凭证时用配置里的。重复调用应复用在途请求。 */
  login(credentials?: Credentials): Promise<LoginResult>;

  isAuthenticated(): boolean;

  bookList(): Promise<Book[]>;

  categoryList(bookId: string): Promise<Category[]>;

  /** 正常 + 归档账户合并返回。 */
  assetList(bookId: string): Promise<Asset[]>;

  syncPull(input: SyncPullInput, options?: { retryPage?: boolean }): Promise<SyncPullPage>;

  /**
   * 写账单：新增/编辑走 `bills`（changelist），删除走 `delIds`（dellist）。
   * 三者共用上游 `bill/syncall` 一条路由，区别只在 `v` 的形状。
   */
  billSync(params: { bills?: Array<Record<string, unknown>>; delIds?: string[] }): Promise<SyncResult>;

  /** 汇率表（`currency/listv2`），用于折算跨币种账单的 `bv/tv`。 */
  currencyList(): Promise<CurrencyRate[]>;

  /**
   * 协议健康检查：只验证「能连上 + 签名被接受 + 响应信封形状对」，
   * 有凭证时顺便验证登录，不拉任何账单数据。
   */
  probe(options?: { withCredentials?: boolean }): Promise<ProbeResult>;

  dispose(): void;
}
