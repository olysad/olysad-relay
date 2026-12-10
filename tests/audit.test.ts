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
      /*
       * Waffo 充值订单（2026-12-10）。这里必须**逐条列出来**，不能只依赖
       * `AUDIT_ACTIONS` 自己「有没有重复项」那条——那份清单是从常量数组生成的，
       * 有人把某个 action 从数组里删掉时它会跟着一起消失，测试照样绿。
       * 只有像上面爱发电那四条、和这里 waffo 这四条一样，在测试里**手写一份**，
       * 删掉任何一个 action 才会真的红。
       *
       * 其中 `waffo.order_credited` / `_cancelled` / `_deleted` 目前只登记类型、
       * 还没有调用方（入账由 Webhook 触发，属 B1 的写域）；仍然要测：
       * 白名单是「接口过滤 + 前端筛选项」的唯一来源，漏一项就是那个动作永远筛不出来。
       */
      "waffo.order_created", "waffo.order_credited", "waffo.order_cancelled", "waffo.order_deleted",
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
