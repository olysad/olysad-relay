/**
 * src/lib/pricing.ts → round6 的纯函数测试。
 *
 * 导入链说明：pricing.ts 顶层 import 了 ./supabase 和 ./config，
 * 但两者顶层都只做「读环境变量 + 定义函数」，不会创建 Supabase 客户端
 * （adminClient() 是懒创建，只有真的查库时才调用），所以导入它不会连数据库。
 * 这里只测 round6 —— 它不涉及任何 IO。
 *
 * 为什么 round6 值得钉住：全站金额都从这里过一遍（cost_usd / estimated_usd），
 * 精度改一位，累计账单和限额判定都会跟着漂。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { round6 } from "../src/lib/pricing";

describe("round6：金额统一保留 6 位小数", () => {
  it("1.2345678 → 1.234568（第 7 位四舍五入）", () => {
    assert.equal(round6(1.2345678), 1.234568);
  });

  it("0.0000004 → 0（不足半个最小单位，直接归零）", () => {
    assert.equal(round6(0.0000004), 0);
  });

  it("0.0000005 → 0.000001（正好半个单位进位）", () => {
    assert.equal(round6(0.0000005), 0.000001);
  });

  it("0 → 0，整数原样返回", () => {
    assert.equal(round6(0), 0);
    assert.equal(round6(3), 3);
    assert.equal(round6(123456), 123456);
  });

  it("本来就不超过 6 位的值不被改动", () => {
    assert.equal(round6(0.123456), 0.123456);
    assert.equal(round6(0.5), 0.5);
    assert.equal(round6(1e-6), 0.000001);
  });

  it("典型的单次调用金额（token × 每百万单价）", () => {
    // 1500 prompt tokens @ $0.30/mtok + 300 completion @ $1.20/mtok
    const usd = (1500 * 0.3 + 300 * 1.2) / 1_000_000; // 0.00081
    assert.equal(round6(usd), 0.00081);
    // 浮点乘法常见的小数尾巴要能被抹平
    assert.equal(round6(0.1 + 0.2), 0.3);
    assert.equal(round6(1.005 * 1e-3), 0.001005);
  });

  it("负数按同样的位数收敛（退款 / 冲正场景不会精度失控）", () => {
    assert.equal(round6(-1.2345678), -1.234568);
  });

  it("负的极小值收敛成 0（实际是 -0：与 0 用 === 相等，只有 Object.is 能区分）", () => {
    const v = round6(-0.0000004);
    // Math.round(-0.4) 得到 -0。这里把行为钉住而不是「修掉」它：
    // -0 === 0 成立，累加、比较、写进 numeric 列都不受影响，业务上无需区分。
    assert.equal(v === 0, true);
    assert.ok(Object.is(v, -0), "round6(-0.0000004) 应当是 -0");
    assert.ok(!Object.is(round6(0.0000004), -0), "正的那一侧应当是 +0");
  });

  it("幂等：已经收敛过的值再过一次不变", () => {
    const once = round6(1.2345678);
    assert.equal(round6(once), once);
    assert.equal(round6(round6(0.0000004)), 0);
  });
});
