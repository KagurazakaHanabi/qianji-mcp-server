/**
 * 备注风格（remark style）。
 *
 * 为什么要这个：钱迹里备注是给人看的，每个人习惯不同 —— 有人把店名缩写成
 * 好打的短名（「ExampleSuper 中央店」→「示例超市」），有人用手头输入法最容易打的分隔符
 * （日文键盘下全角空格「　」比半角空格更顺手）。这些属于**个人习惯**，
 * 不该硬编码在工具里，也不该每次调用都手打一遍。
 *
 * 配置文件（JSON，默认 `data/remark-style.json`，可用 QIANJI_REMARK_STYLE 指定）：
 *
 *   {
 *     "separator": "　",              // 商户与明细之间
 *     "itemSeparator": "／",          // 明细之间
 *     "aliases": { "ExampleSuper 中央店": "示例超市", "SampleBurger": "汉堡店" }
 *   }
 *
 * 别名规则：
 * - 先精确匹配，再按「最长命中的别名键」做**整名替换** —— 命中后整个名字换成别名值，
 *   不会留下「SampleMart 中央店 → コンビニ中央店」这种尾巴。
 * - 商户名与商品明细**都**会走别名（小票上商品名时简时繁，需要统一成一种写法）。
 * - 例：`"SampleMart": "コンビニ"`、`"カップ麺": "麺"`。
 *
 * 文件不存在或 JSON 坏了都不报错，回落到内置默认风格。
 * 用 `loadRemarkStyleCached` 读取时按 mtime+size 缓存：改完配置下一次记账就生效，不用重启。
 */
import { readFileSync, statSync } from "node:fs";

export interface RemarkStyle {
  /** 商户与明细之间的分隔符。 */
  separator: string;
  /** 多条明细之间的分隔符。 */
  itemSeparator: string;
  /** 商户名替换表：原文 → 缩写。 */
  aliases: Record<string, string>;
}

export const DEFAULT_REMARK_STYLE: RemarkStyle = {
  separator: "　",
  itemSeparator: "／",
  aliases: {},
};

export interface RemarkParts {
  /** 商户 / 店名，会走别名替换。 */
  merchant?: string;
  /** 商品明细，会各自走别名替换，再按顺序用 itemSeparator 拼接。 */
  items?: string[];
  /** 自由文本说明，放在最后（不做别名替换）。 */
  note?: string;
}

function clean(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

/**
 * 分隔符专用：**不能** trim。
 *
 * `String.prototype.trim()` 把全角空格 U+3000 也当空白，于是 `"　".trim() === ""`，
 * 配置里写「分隔符也用全角空格」会被静默判成空值、悄悄回落到默认的「／」
 * ——用户手动改配置却「没生效」就是这么来的。
 */
function cleanSeparator(v: unknown, fallback: string): string {
  if (typeof v !== "string" || v === "") return fallback;
  return v.length > 10 ? v.slice(0, 10) : v;
}

/** 读取备注风格配置；任何异常都回落到默认风格（这条路径不该让记账失败）。 */
export function loadRemarkStyle(path: string | undefined): RemarkStyle {
  if (!path) return DEFAULT_REMARK_STYLE;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return DEFAULT_REMARK_STYLE;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_REMARK_STYLE;
  }
  if (typeof parsed !== "object" || parsed === null) return DEFAULT_REMARK_STYLE;
  const obj = parsed as Record<string, unknown>;
  const aliasesRaw = obj["aliases"];
  const aliases: Record<string, string> = {};
  if (typeof aliasesRaw === "object" && aliasesRaw !== null) {
    for (const [k, v] of Object.entries(aliasesRaw as Record<string, unknown>)) {
      const value = clean(v);
      if (value) aliases[k] = value;
    }
  }
  return {
    separator: cleanSeparator(obj["separator"], DEFAULT_REMARK_STYLE.separator),
    itemSeparator: cleanSeparator(obj["itemSeparator"], DEFAULT_REMARK_STYLE.itemSeparator),
    aliases,
  };
}

/**
 * 带缓存的读取：按 mtime + size 判断文件有没有变。
 *
 * 为什么需要：MCP server 是长驻进程，启动时读一次配置的话，用户改完文件必须重启才生效
 * （踩过这个坑）。这里每次记账前调一次，stat 很便宜，改完文件下一笔就生效。
 */
export function loadRemarkStyleCached(path: string | undefined): RemarkStyle {
  if (!path) return DEFAULT_REMARK_STYLE;
  let stamp: { mtimeMs: number; size: number };
  try {
    const st = statSync(path);
    stamp = { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return DEFAULT_REMARK_STYLE;
  }
  if (cached && cached.path === path && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return cached.style;
  }
  const style = loadRemarkStyle(path);
  cached = { path, ...stamp, style };
  return style;
}

let cached: { path: string; mtimeMs: number; size: number; style: RemarkStyle } | undefined;

/**
 * 名称 → 别名。先精确匹配，再按「最长命中的别名键」整名替换。
 *
 * 整名替换而不是局部替换，是为了让「SampleMart 中央店」直接变成「コンビニ」，
 * 而不是留下分店后缀。同一个表同时作用于商户名和商品明细。
 */
export function applyAlias(style: RemarkStyle, name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") return trimmed;
  const exact = style.aliases[trimmed];
  if (exact) return exact;
  let bestKey = "";
  for (const key of Object.keys(style.aliases)) {
    if (key !== "" && trimmed.includes(key) && key.length > bestKey.length) bestKey = key;
  }
  if (!bestKey) return trimmed;
  return style.aliases[bestKey]!;
}

/**
 * 按风格拼备注。全部为空则返回 undefined（调用方据此决定是否省略 remark 字段）。
 *
 * 例：merchant="ExampleSuper 中央店"、items=["三明治","气泡水"]、
 * aliases={"ExampleSuper 中央店":"示例超市","カップ麺":"麺"}、
 * separator="　"、itemSeparator="　"
 *   → "示例超市　三明治　气泡水"
 */
export function formatRemark(style: RemarkStyle, parts: RemarkParts): string | undefined {
  const segments: string[] = [];
  const merchant = clean(parts.merchant);
  if (merchant) segments.push(applyAlias(style, merchant));
  const items = (parts.items ?? [])
    .map((x) => applyAlias(style, x))
    .filter((x) => x !== "");
  if (items.length > 0) segments.push(items.join(style.itemSeparator));
  const note = clean(parts.note);
  if (note) segments.push(note);
  if (segments.length === 0) return undefined;
  return segments.join(style.separator).slice(0, 500);
}
