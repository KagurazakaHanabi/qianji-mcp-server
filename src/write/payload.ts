/**
 * 上游写接口的报文构造（`bill/syncall`）。
 *
 * 这里只做「领域对象 → 上游 JSON」的机械转换，不做任何业务判断。
 *
 * 两个容易踩的点（都来自 2026-11-04 官方 Windows 客户端 4.5.11 的真实抓包）：
 *   1. `v` 是**两层字符串化**：外层是 form 的 `v=<JSON>`，其中 `bills.changelist`
 *      的值又是账单数组的 JSON 字符串。
 *   2. `id` / `bookid` 是 19 位 int64，超出 JS 安全整数。上游要的是 JSON **数字**，
 *      不能加引号；所以这里用 `@@big:<digits>@@` 占位，序列化后再把引号去掉。
 */
import { BILL_STATUS } from "../core/protocol.js";

const BIG_PLACEHOLDER = /"@@big:(\d+)@@"/g;

/** 把一串数字标记成「序列化时不要加引号的原始数字字面量」。 */
export function bigLiteral(digits: string | number | bigint): string {
  return `@@big:${String(digits)}@@`;
}

/** JSON.stringify 的替代品：`bigLiteral()` 产生的占位符会还原成裸数字。 */
export function stringifyWithBigInts(value: unknown): string {
  return JSON.stringify(value).replace(BIG_PLACEHOLDER, "$1");
}

/** `extra.curr`：跨币种账单的汇率快照。 */
export interface ExtraCurr {
  /** 源币种（账户币种）。 */
  ss: string;
  /** 源金额，等于 `money`。 */
  sv: number;
  /** 本位币币种。 */
  bs: string;
  /** 折算成本位币的金额。 */
  bv: number;
  /** 目标币种：普通记账时等于 `bs`，转账时是转入账户币种。 */
  ts: string;
  /** 目标金额。 */
  tv: number;
}

/** 账单的 `extra` 字段。 */
export interface BillExtra {
  baoxiaoed: number;
  baoxiaotime: number;
  baoxiaov: number;
  transfee: number;
  /** 只有跨币种时才出现。 */
  curr?: ExtraCurr;
  /** 标签，M1 不实现，原样保留读到的值。 */
  tags: string[] | null;
}

export const DEFAULT_EXTRA: BillExtra = {
  baoxiaoed: 0,
  baoxiaotime: 0,
  baoxiaov: -1,
  transfee: 0,
  tags: null,
};

/** 构造一条 upstream 账单对象所需的全部信息。 */
export interface BillDraft {
  /** 19 位字符串。 */
  id: string;
  /** 上游 userid（十六进制字符串），不要当数字。 */
  userId: string;
  /** 账本 id，字符串；默认账本为 "-1"。 */
  bookId: string;
  /** BILL_TYPE。 */
  type: number;
  /** 账户原币金额，已按币种最小单位取整。 */
  money: number;
  cateId: number;
  /** 支出/收入账户 id；转账时为 -1。 */
  assetId: number;
  /** 转账转出账户 id；非转账 -1。 */
  fromId: number;
  /** 转账转入账户 id；非转账 -1。 */
  targetId: number;
  /** 账单时间（Unix 秒）。 */
  time: number;
  /** 记录创建时间（Unix 秒）。编辑时应保留原值。 */
  createTime: number;
  /** 记录更新时间（Unix 秒）。 */
  updateTime: number;
  remark: string;
  /** 账户名快照，上游客户端会存一份，便于重命名后仍可读。 */
  fromAct: string | null;
  targetAct: string | null;
  extra: BillExtra;
}

/**
 * 领域对象 → 上游账单 JSON。
 *
 * 字段集合照抄官方 Windows 客户端的推送体；多传字段不会有害，缺字段会导致
 * 服务端按默认值补（例如漏 `status` 会让账单变成已同步态）。
 */
export function buildBillObject(draft: BillDraft): Record<string, unknown> {
  return {
    id: bigLiteral(draft.id),
    userid: draft.userId,
    bookid: draft.bookId === "-1" ? -1 : bigLiteral(draft.bookId),
    type: draft.type,
    remark: draft.remark,
    money: draft.money,
    status: BILL_STATUS.NOT_SYNCED,
    cateid: draft.cateId,
    time: draft.time,
    createtime: draft.createTime,
    updatetime: draft.updateTime,
    assetid: draft.assetId,
    fromid: draft.fromId,
    targetid: draft.targetId,
    category: null,
    extra: serializeExtra(draft.extra),
    fromact: draft.fromAct,
    targetact: draft.targetAct,
    packid: -1,
    platform: 0,
    username: null,
    bookname: null,
    images: null,
  };
}

function serializeExtra(extra: BillExtra): Record<string, unknown> {
  const out: Record<string, unknown> = {
    baoxiaoed: extra.baoxiaoed,
    baoxiaotime: extra.baoxiaotime,
    baoxiaov: extra.baoxiaov,
    transfee: extra.transfee,
  };
  if (extra.curr) out["curr"] = extra.curr;
  out["tags"] = extra.tags;
  return out;
}

/** 新增/编辑：`{"bills":{"changelist":"[<账单数组的 JSON 字符串>]"}}` */
export function buildChangePayload(bills: Array<Record<string, unknown>>): Record<string, string> {
  const arrayText = `[${bills.map((b) => stringifyWithBigInts(b)).join(",")}]`;
  return { v: JSON.stringify({ bills: { changelist: arrayText } }) };
}

/** 删除：`{"bills":{"dellist":[<id>,…]}}` */
export function buildDeletePayload(ids: string[]): Record<string, string> {
  return { v: stringifyWithBigInts({ bills: { dellist: ids.map((id) => bigLiteral(id)) } }) };
}

/**
 * 生成账单 id：`epochMs × 10^6 + 序号`，19 位、天然递增。
 *
 * `previousId` 用来保证同一进程内单调递增（同一毫秒内连发两条也不会撞）。
 */
export function nextBillId(previousId?: string, nowMs: number = Date.now()): string {
  const base = BigInt(Math.floor(nowMs)) * 1_000_000n;
  if (!previousId) return base.toString();
  const prev = BigInt(previousId);
  const candidate = prev + 1n;
  return candidate > base ? candidate.toString() : base.toString();
}
