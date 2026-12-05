/**
 * 上游防重放参数生成。
 *
 * tok 部分两个公开实现完全一致，可视为已交叉验证：
 *   encreqid = md5(reqidv2 + "michaeljackson")
 *   tok      = md5(reqidv2 + "1172020" + ctrl + encreqid + act)
 *
 * reqidv2 有两种候选生成方式，见 ClientProfile.reqidStrategy：
 *   derived: md5(pkg + (epochMs + |vs| + 9081127) + ctrl + act + "free20170908&x_*1127")
 *   uuid   : md5(uuid4)
 *
 * 这些盐值没有保密价值——它们写死在官方 App 里，作用只是让服务端做
 * 完整性/防重放校验；真正的认证是 utoken。
 */
import { createHash, randomUUID } from "node:crypto";

import { COMMON_HEADERS, SIGN_ALGO_VERSION, type ClientProfile } from "./protocol.js";

const REQ_SALT = "michaeljackson";
const TOK_CONST = "1172020";

const MD5_RE = /^[0-9a-f]{32}$/;

export function md5(input: string | Uint8Array): string {
  return createHash("md5").update(input).digest("hex");
}

/** 上游要的是密码的裸 MD5，不加盐，不改大小写。 */
export function hashPassword(plaintext: string): string {
  return md5(plaintext);
}

export function isMd5Hash(value: unknown): value is string {
  return typeof value === "string" && MD5_RE.test(value);
}

export interface Signature {
  reqidv2: string;
  tok: string;
  algoVersion: string;
}

export function createTok(reqidv2: string, ctrl: string, act: string): string {
  const encreqid = md5(reqidv2 + REQ_SALT);
  return md5(reqidv2 + TOK_CONST + ctrl + encreqid + act);
}

export function createReqIdv2Derived(
  ctrl: string,
  act: string,
  profile: ClientProfile,
  epochMs: number,
): string {
  if (!profile.reqidSecret) {
    throw new Error(`profile ${profile.id} 缺少 reqidSecret`);
  }
  const shiftedMs = epochMs + Number(profile.vs) + (profile.reqidMsShift ?? 0);
  return md5((profile.pkg ?? COMMON_HEADERS.pkg) + String(shiftedMs) + ctrl + act + profile.reqidSecret);
}

export interface SignOptions {
  /** 用于 derived 策略的时间戳（毫秒），测试时可注入。 */
  epochMs?: number;
  /** 注入的 reqidv2，用于测试向量。 */
  reqidv2?: string;
}

export function signRequest(ctrl: string, act: string, profile: ClientProfile, opts: SignOptions = {}): Signature {
  const reqidv2 =
    opts.reqidv2 ??
    (profile.reqidStrategy === "derived"
      ? createReqIdv2Derived(ctrl, act, profile, opts.epochMs ?? Date.now())
      : md5(randomUUID()));
  return { reqidv2, tok: createTok(reqidv2, ctrl, act), algoVersion: SIGN_ALGO_VERSION };
}
