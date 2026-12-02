/**
 * src/lib/auth.ts → 会话签名 / 校验的纯函数测试。
 *
 * 为什么值得测：会话是自签 HMAC，一旦「篡改能过」「版本不签进去」，
 * 等于全站账号可伪造或撤销失效。这里覆盖往返、篡改、空值三种情况。
 *
 * 注意：`sessionSecret()` 在没配 SESSION_SECRET 时用进程内随机值，
 * 所以只能在**同一进程内**签/验；测试不依赖环境变量、不连数据库。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { signSession, verifySession } from "../src/lib/auth";

const user = {
  id: 7,
  username: "alice",
  role: "user" as const,
  sessionVersion: 3,
};

describe("会话签名", () => {
  it("签出来的令牌能验回原样，包含会话版本", () => {
    const token = signSession(user);
    const parsed = verifySession(token);
    assert.ok(parsed);
    assert.equal(parsed.id, 7);
    assert.equal(parsed.username, "alice");
    assert.equal(parsed.role, "user");
    assert.equal(parsed.sessionVersion, 3);
  });

  it("版本号参与签名，不是随便能填的明文字段", () => {
    const a = signSession({ ...user, sessionVersion: 1 });
    const b = signSession({ ...user, sessionVersion: 2 });
    assert.notEqual(a, b);
  });

  it("改动任何一个字符都会验签失败", () => {
    const token = signSession(user);
    const last = token.slice(-1);
    const tampered = token.slice(0, -1) + (last === "A" ? "B" : "A");
    assert.equal(verifySession(tampered), null);
  });

  it("空值 / 缺分隔符 / 格式不对一律 null", () => {
    assert.equal(verifySession(undefined), null);
    assert.equal(verifySession(null), null);
    assert.equal(verifySession(""), null);
    assert.equal(verifySession("abc"), null);
    assert.equal(verifySession("onlypayload."), null);
  });
});
