/**
 * 统一错误类型。
 *
 * 对 MCP 层的约定：工具永远不向上抛裸异常，一律转成
 * `{ ok: false, error: { kind, code, message, hint?, details? } }` 这种稳定形状，
 * 让模型可以可靠地分支处理，而不是去猜一段自然语言。
 */

export type ErrorKind =
  | "config" // 本地配置问题（缺环境变量等），agent 无需重试
  | "auth" // 凭证错误 / token 失效且无法自动恢复
  | "signature" // 上游拒绝了我们的签名 → 大概率协议变了
  | "upstream" // 上游业务错误或 HTTP 5xx，可重试
  | "timeout" // 网络超时，可重试
  | "contract" // 响应形状不符合预期 → 协议变更，必须人工介入
  | "storage" // 本地 SQLite 出错
  | "not_found" // 查询目标不存在
  | "invalid"; // 调用方参数不合法（金额为负、分类名有歧义等），改参数再试

export interface QianjiErrorInit {
  kind: ErrorKind;
  code?: number | string;
  message: string;
  /** 给 agent 的下一步建议，一句话。 */
  hint?: string;
  details?: Record<string, unknown>;
}

export class QianjiError extends Error {
  readonly kind: ErrorKind;
  readonly code: number | string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(init: QianjiErrorInit) {
    super(init.message);
    this.name = "QianjiError";
    this.kind = init.kind;
    this.code = init.code ?? 0;
    this.hint = init.hint;
    this.details = init.details;
  }

  /** 是否可以安全重试（幂等读操作）。 */
  get retryable(): boolean {
    return this.kind === "upstream" || this.kind === "timeout";
  }

  toJSON(): Record<string, unknown> {
    return {
      kind: this.kind,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isQianjiError(e: unknown): e is QianjiError {
  return e instanceof QianjiError;
}

/** 把任意异常收敛成 QianjiError，保证工具层只有一个错误形状。 */
export function toQianjiError(e: unknown): QianjiError {
  if (isQianjiError(e)) return e;
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    return new QianjiError({
      kind: "upstream",
      message: e.message,
      ...(cause ? { details: { cause: String(cause) } } : {}),
    });
  }
  return new QianjiError({ kind: "upstream", message: String(e) });
}

/** 从响应体里摘出缺失的字段路径，用于 contract 错误。 */
export class ContractError extends QianjiError {
  constructor(route: string, missing: string[], sample?: unknown) {
    super({
      kind: "contract",
      message: `${route} 的响应结构与预期不符，缺少字段: ${missing.join(", ") || "(未知)"}`,
      hint: "上游可能升级了协议；先跑 qianji_probe 检查协议状态，不要基于脏数据继续。",
      details: {
        route,
        missing,
        ...(sample === undefined ? {} : { sample: truncate(sample) }),
      },
    });
  }
}

function truncate(value: unknown, max = 600): unknown {
  try {
    const s = JSON.stringify(value);
    if (typeof s !== "string") return value;
    return s.length <= max ? value : `${s.slice(0, max)}…`;
  } catch {
    return String(value);
  }
}
