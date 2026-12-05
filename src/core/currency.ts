/**
 * 币种与金额精度。
 *
 * 为什么需要这个文件：钱迹的 `extra.curr` 里 `bv/tv` 是**折算值**，官方客户端算出
 * 两位小数就提交；但我们自己的实现按「币种最小单位」取整（JPY 0 位、CNY 2 位、
 * KWD 3 位），这样用户在 App 里看到的数字就是最终数字，不用手动改。
 *
 * 上游没有「小数位数」字段（`currency/listv2` 只给 symbol/name/baseprice/pricetime），
 * 所以这里内置 ISO 4217 的最小单位表，未收录的币种按 2 位（最常见的默认值）。
 */

/** ISO 4217 中最小单位不是 2 位的币种。没列出的按 2 位处理。 */
export const MINOR_UNITS: Readonly<Record<string, number>> = {
  // 0 位小数（无辅币）
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  // 3 位小数
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  // 4 位小数
  CLF: 4,
  UYW: 4,
};

/**
 * 币种的小数位数。
 *
 * 大小写不敏感；空串/未知币种一律按 2 位处理——宁可多留两位，
 * 也不要把用户的钱截断。
 */
export function minorUnits(currency: string): number {
  const code = currency.trim().toUpperCase();
  return MINOR_UNITS[code] ?? 2;
}

/** 按币种最小单位四舍五入。JPY 100.4 → 100，CNY 100.456 → 100.46。 */
export function roundToMinor(amount: number, currency: string): number {
  if (!Number.isFinite(amount)) {
    throw new Error(`金额不是有限数字：${String(amount)}`);
  }
  const digits = minorUnits(currency);
  // toFixed 再做一次四舍五入，避免 0.1+0.2 这类二进制误差带出 0.30000000000000004。
  return Number(amount.toFixed(digits));
}

/**
 * 换算差额是否「足够小」——用于校验用户显式传入的折算值。
 * 允许 1 个最小单位以内的差异（官方客户端会做四舍五入，边界上差 1 分很正常）。
 */
export function withinOneMinorUnit(a: number, b: number, currency: string): boolean {
  const tolerance = 10 ** -minorUnits(currency);
  // 浮点比较留一点余量，避免 0.1 表示为 0.1000000000000000055 时误判。
  return Math.abs(a - b) <= tolerance * (1 + 1e-9) + 1e-12;
}

/**
 * 汇率表：键是币种代码，值是该币种兑 CNY 的汇率（与 `currency/listv2` 的
 * `baseprice` 同口径：CNY = 1.0，JPY ≈ 0.042165）。
 */
export interface CurrencyRates {
  readonly prices: Readonly<Record<string, number>>;
  /** 汇率快照时间（Unix 秒），来自 `pricetime`。 */
  readonly priceTime?: number;
}

/**
 * 按汇率把金额从 `from` 换算成 `to`，并按 `to` 的最小单位取整。
 *
 * 上游汇率表是「兑 CNY」的，所以先折成 CNY 再折成目标币种：
 *   inCNY = amount × prices[from]
 *   result = inCNY ÷ prices[to]
 */
export function convertAmount(amount: number, from: string, to: string, rates: CurrencyRates): number {
  const src = from.trim().toUpperCase();
  const dst = to.trim().toUpperCase();
  if (src === dst) return roundToMinor(amount, dst);
  const fromPrice = rates.prices[src];
  const toPrice = rates.prices[dst];
  if (fromPrice === undefined || fromPrice <= 0) {
    throw new Error(`汇率表里没有币种 ${src}`);
  }
  if (toPrice === undefined || toPrice <= 0) {
    throw new Error(`汇率表里没有币种 ${dst}`);
  }
  return roundToMinor((amount * fromPrice) / toPrice, dst);
}
