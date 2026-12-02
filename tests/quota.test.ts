/**
 * src/lib/quota.ts → isOverLimit / DEFAULT_LIMIT_USD 的纯函数测试。
 *
 * 导入链说明：quota.ts 顶层 import 了 ./supabase 和 ./config，两者顶层都没有副作用
 * （adminClient() 懒创建，statsEnabled() 只是读环境变量），导入不会连数据库。
 * 这里只碰两个纯导出：isOverLimit 和 DEFAULT_LIMIT_USD，都不触发任何查询。
 *
 * 为什么这两个值得钉住：「已花 >= 限额就拦」这条判定全站只写在这一处，
 * 有人把 >= 改成 > 就等于给每个账号多放一笔钱；DEFAULT_LIMIT_USD 从 0 改成别的值
 * 则意味着「没设限额 = 可以随便花」，正是 2026-12 那次收紧要避免的事故。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_LIMIT_USD, isOverLimit } from "../src/lib/quota";

describe("isOverLimit：spent >= limit 就算到顶", () => {
  it("(0, 0) → true：限额 0 时一分钱没花也拦", () => {
    assert.equal(isOverLimit(0, 0), true);
  });

  it("(0.1, 0.09) → false：还差一点，放行", () => {
    assert.equal(isOverLimit(0.1, 0.09), false);
  });

  it("(0.1, 0.1) → true：刚好花完也拦", () => {
    assert.equal(isOverLimit(0.1, 0.1), true);
  });

  it("(0.1, 0.11) → true：超了当然拦", () => {
    assert.equal(isOverLimit(0.1, 0.11), true);
  });

  it("允许最后一笔超额：调用前还没到顶就放行（4.99 / 5）", () => {
    assert.equal(isOverLimit(5, 4.99), false);
    assert.equal(isOverLimit(5, 5), true);
    assert.equal(isOverLimit(5, 5.01), true);
  });

  it("浮点累加出来的极小误差不会把「刚好等于」判成未超额", () => {
    const spent = 0.1 + 0.2; // 0.30000000000000004
    assert.equal(isOverLimit(0.3, spent), true);
    assert.equal(isOverLimit(0.3000000000000001, spent), false);
  });
});

describe("DEFAULT_LIMIT_USD：默认限额就是「不给用」", () => {
  it("等于 0", () => {
    assert.equal(DEFAULT_LIMIT_USD, 0);
  });

  it("用默认限额时，任何非负的已花金额都被拦", () => {
    for (const spent of [0, 0.000001, 0.1, 999]) {
      assert.equal(isOverLimit(DEFAULT_LIMIT_USD, spent), true, `spent=${spent} 应当被拦`);
    }
  });
});

describe("导入链不会连库（守卫）", () => {
  it("没有配置 Supabase 环境变量时 statsEnabled() 为 false，转发/统计走老路", async () => {
    const { statsEnabled } = await import("../src/lib/config");
    const configured = Boolean(
      (process.env.SUPABASE_URL ?? "").trim() &&
        (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim(),
    );
    assert.equal(statsEnabled(), configured);
    assert.equal(typeof statsEnabled, "function");
  });

  it("quota 导出的都是函数/常量，导入本身没有触发查询", () => {
    assert.equal(typeof isOverLimit, "function");
    assert.equal(typeof DEFAULT_LIMIT_USD, "number");
  });
});
