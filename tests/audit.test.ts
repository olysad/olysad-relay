/**
 * src/lib/audit.ts → 动作白名单的测试。
 *
 * 为什么值得测：`AUDIT_ACTIONS` 同时是查询接口的过滤白名单和前端筛选项来源。
 * 漏一项，那个动作就筛不出来；多一项废话，接口会接受一个永远不会出现的值。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AUDIT_ACTIONS, isAuditAction } from "../src/lib/audit";

describe("审计动作白名单", () => {
  it("合法动作能被识别", () => {
    for (const action of [
      "auth.login", "user.ban", "user.limit", "settings.update", "billing.charge",
      "afdian.order_created", "afdian.order_credited", "afdian.order_cancelled", "afdian.order_deleted",
    ]) {
      assert.equal(isAuditAction(action), true, action);
    }
  });

  it("未知动作一律拒绝", () => {
    for (const action of ["", "user", "user.ban ", "DROP TABLE", "auth.login_failed_x"]) {
      assert.equal(isAuditAction(action), false, action);
    }
  });

  it("白名单没有重复项", () => {
    assert.equal(new Set(AUDIT_ACTIONS).size, AUDIT_ACTIONS.length);
  });
});
