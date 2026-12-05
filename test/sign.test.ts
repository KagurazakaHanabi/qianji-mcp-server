import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLIENT_PROFILES } from "../src/core/protocol.js";
import { createReqIdv2Derived, createTok, hashPassword, isMd5Hash, md5, signRequest } from "../src/core/sign.js";

const profile = CLIENT_PROFILES["4.5.1b3"]!;

describe("sign", () => {
  it("密码是裸 MD5（与参考实现一致，不加盐）", () => {
    assert.equal(hashPassword("123456"), "e10adc3949ba59abbe56e057f20f883e");
    assert.equal(hashPassword("123456"), md5("123456"));
  });

  it("tok 与第三方实现逐字节一致", () => {
    // 公式来源：ljq29/MCP_qianji qianji/sign.py generate_sign()，已与本站实现核对。
    // tok = md5(reqidv2 + "1172020" + ctrl + md5(reqidv2 + "michaeljackson") + act)
    assert.equal(
      createTok("76ac66badd5fbfd7a7f8257469436710", "category", "listv2"),
      "d1ec8f1ff0b4dcd9e6e962de9eb5f033",
    );
  });

  it("4.5.1b3 画像的 reqidv2 派生是确定性的", () => {
    assert.equal(
      createReqIdv2Derived("category", "listv2", profile, 1_770_000_000_000),
      "a49200e153e3e61720772d44f8fba407",
    );
  });

  it("同样输入不同 ctrl/act 必须得到不同 reqidv2（防重放要能区分请求）", () => {
    const a = createReqIdv2Derived("category", "listv2", profile, 1_770_000_000_000);
    const b = createReqIdv2Derived("book", "list", profile, 1_770_000_000_000);
    assert.notEqual(a, b);
  });

  it("uuid 画像每次生成不同的 reqidv2，但 tok 自洽", () => {
    const uuidProfile = CLIENT_PROFILES["4.3.7"]!;
    const a = signRequest("book", "list", uuidProfile);
    const b = signRequest("book", "list", uuidProfile);
    assert.match(a.reqidv2, /^[0-9a-f]{32}$/);
    assert.match(b.reqidv2, /^[0-9a-f]{32}$/);
    assert.notEqual(a.reqidv2, b.reqidv2);
    assert.equal(a.tok, createTok(a.reqidv2, "book", "list"));
  });

  it("isMd5Hash 只接受 32 位 hex", () => {
    assert.equal(isMd5Hash("e10adc3949ba59abbe56e057f20f883e"), true);
    assert.equal(isMd5Hash("123456"), false);
    assert.equal(isMd5Hash(123456), false);
  });
});
