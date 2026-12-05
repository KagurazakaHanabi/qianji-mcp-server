/**
 * 时间解析：字符串时间一律按「运行环境的本地时区」解释，不写死任何时区。
 *
 * Node 的本地时区来自操作系统（Windows/macOS/Linux 都跟着系统设置走）；
 * MCP 宿主启动子进程时会继承宿主环境，所以默认就是运行环境的本地时区。
 *
 * 如果部署机时区与记账人所在时区不一致（典型：VPS 跑在 UTC），用 QIANJI_TZ 覆盖，
 * 例如 QIANJI_TZ=Asia/Tokyo；上游请求头 timezoneoffset 也用同一套逻辑计算。
 */

const TZ_ENV = "QIANJI_TZ";

/** QIANJI_TZ 的值（去掉空白；空串视为未设置）。 */
export function configuredTimeZone(): string | undefined {
  const raw = process.env[TZ_ENV];
  if (raw === undefined) return undefined;
  const v = raw.trim();
  return v === "" ? undefined : v;
}

export function isValidTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** 瑞典语的公历短日期按 ISO 年-月-日排列。每次聚合复用一个 formatter。 */
export function calendarDateFormatter(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: timeZoneName(), year: "numeric", month: "2-digit", day: "2-digit",
  });
}

/** 当前生效的 IANA 时区名，例如 "Asia/Tokyo"。 */
export function timeZoneName(): string {
  return configuredTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
}

/**
 * 某一时刻、当前生效时区相对 UTC 的偏移（秒，东为正：东京 = +32400）。
 * 不传 tz 时用系统时区（`Date#getTimezoneOffset` 的反号），传了就用 IANA 名精确算，含夏令时。
 */
export function zoneOffsetSeconds(epochSeconds?: number, tz?: string): number {
  const at = epochSeconds ?? Math.floor(Date.now() / 1000);
  const zone = tz ?? configuredTimeZone();
  if (zone === undefined) return -new Date(at * 1000).getTimezoneOffset() * 60;
  return zoneOffsetAt(zone, at * 1000);
}

/** ISO 8601 with the configured local offset at the instant of the bill. */
export function formatOccurredAt(seconds: number): string {
  const offset = zoneOffsetSeconds(seconds);
  const wall = new Date((seconds + offset) * 1000).toISOString().slice(0, 19);
  const minutes = Math.floor(Math.abs(offset) / 60);
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return `${wall}${offset < 0 ? "-" : "+"}${hours}:${String(minutes % 60).padStart(2, "0")}`;
}

/** 便于展示：「Asia/Tokyo (UTC+09:00)」。 */
export function describeTimeZone(epochSeconds?: number): string {
  const offset = zoneOffsetSeconds(epochSeconds);
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 3600)).padStart(2, "0");
  const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
  return `${timeZoneName()} (UTC${sign}${hh}:${mm})`;
}

/** 把某一时刻按当前时区渲染成「2026-11-15 02:04:00」这种可读文本。 */
export function formatLocal(epochSeconds: number, tz?: string): string {
  const zone = tz ?? configuredTimeZone();
  return new Date(epochSeconds * 1000).toLocaleString("zh-CN", {
    hour12: false,
    ...(zone === undefined ? {} : { timeZone: zone }),
  });
}

/**
 * 解析「人间时间」为 Unix 秒。支持：
 *   - 纯数字（≥9 位）：直接当 Unix 秒；
 *   - `2026-11-15` / `2026/11/15`：本地时区的 00:00:00；endOfDay=true 时取 23:59:59；
 *   - `2026-11-15 02:04` / `2026-11-15T02:04` / 带秒：本地时区；
 *   - 带 `Z` 或 `±HH:MM` 偏移的 ISO：按偏移解释（不猜本地时区）。
 * 解析不了返回 undefined，由调用方决定报什么错。
 */
export function parseLocalTime(
  raw: string,
  options: { endOfDay?: boolean; timeZone?: string } = {},
): number | undefined {
  const text = raw.trim();
  if (text === "") return undefined;

  if (/^\d{9,}$/.test(text)) return Number(text);

  const tz = options.timeZone ?? configuredTimeZone();

  const dateOnly = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (dateOnly) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    if (!validDate(y, mo, d)) return undefined;
    if (options.endOfDay) {
      const next = new Date(Date.UTC(y, mo - 1, d + 1));
      return wallToEpoch(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, tz) - 1;
    }
    return wallToEpoch(y, mo, d, 0, 0, 0, tz);
  }

  const wall = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(text);
  if (wall) {
    const y = Number(wall[1]);
    const mo = Number(wall[2]);
    const d = Number(wall[3]);
    const h = Number(wall[4]);
    const mi = Number(wall[5]);
    const s = wall[6] === undefined ? 0 : Number(wall[6]);
    if (!validDate(y, mo, d) || h > 23 || mi > 59 || s > 59) return undefined;
    return wallToEpoch(y, mo, d, h, mi, s, tz);
  }

  // Date.parse 会将 2 月 30 日归一化到 3 月。先独立验证印刷日期和时分。
  const iso = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(text);
  if (!iso || !validDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) ||
      Number(iso[4]) > 23 || Number(iso[5]) > 59 || Number(iso[6] ?? 0) > 59) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function validDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

function wallToEpoch(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  tz: string | undefined,
): number {
  if (tz === undefined) {
    return Math.floor(new Date(y, mo - 1, d, h, mi, s, 0).getTime() / 1000);
  }
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  // 本地时间 = UTC + 偏移，所以 UTC = 本地 - 偏移；偏移本身依赖具体时刻，迭代两次收口（跨夏令时也够用）。
  let ms = wall - zoneOffsetAt(tz, wall) * 1000;
  ms = wall - zoneOffsetAt(tz, ms) * 1000;
  return Math.floor(ms / 1000);
}

function zoneOffsetAt(tz: string, ms: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string): number => {
    const found = parts.find((p) => p.type === type);
    return found === undefined ? 0 : Number(found.value);
  };
  const hour = get("hour") % 24; // 某些 ICU 版本把午夜格式化成 24
  const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), hour, get("minute"), get("second"));
  return Math.round((asUTC - Math.floor(ms / 1000) * 1000) / 1000);
}
