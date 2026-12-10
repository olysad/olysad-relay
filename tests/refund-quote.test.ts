/**
 * 退款金额纯计算（`lib/refundQuote.ts`）的单元测试。
 *
 * 覆盖用户 2026-12-10 明确列出的每一条边界：
 * 正常退款 / 一分没用 / 全部用完 / 用超了 / 服务费为 0 /
 * 总额度为 0 / 汇率为 0 / 汇率负数 / NaN / 取整规则 / 负使用量。
 *
 * 这份文件只测纯函数，**不连库、不 import next**。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  calcRefundable,
  calcRefundableSafe,
  REFUND_QUOTE_INVALID,
  refundableNow,
} from "../src/lib/refundQuote";

/** 过渡期典型单：本金 1.0 + 服务费 0.1 = 总实付 1.1，获得额度 1.0 */
const BASE = { totalPaidUsd: 1.1, creditedUsd: 1.0, usedUsd: 0.3, rateUsdCny: 7.0 };

describe("A. 公式本身", () => {
  it("A-1 示例复现：1.1 / 1.0 / 0.3 → 0.77 USD（验收标准）", () => {
    /*
     * 这是用户给的验收数字，必须一分不差。
     * 推导：1.1 × (1 − 0.3/1.0) = 1.1 × 0.7 = 0.77
     */
    const q = calcRefundable(BASE);
    assert.equal(q.refundableUsd, 0.77);
  });

  it("A-2 可退人民币 = 可退实付 × 汇率", () => {
    const q = calcRefundable(BASE);
    // 0.77 × 7.0 = 5.39
    assert.equal(q.refundableCny, 5.39);
  });

  it("A-3 一分没用 → 全额退（1.1 USD）", () => {
    const q = calcRefundable({ ...BASE, usedUsd: 0 });
    assert.equal(q.refundableUsd, 1.1);
    // 1.1 × 7.0 = 7.700000000000001，分位向下取整 = 7.7
    assert.equal(q.refundableCny, 7.7);
  });

  it("A-4 全部用完 → 0", () => {
    const q = calcRefundable({ ...BASE, usedUsd: 1.0 });
    assert.equal(q.refundableUsd, 0);
    assert.equal(q.refundableCny, 0);
  });
});

describe("B. 已用超额：不得为负", () => {
  it("B-1 用超了（1.5 > 1.0）→ 归 0，不是负数", () => {
    /*
     * 关键边界：Math.max(0, ...) 兜底。
     * 不兜的话 1.1 × (1 − 1.5) = −0.55，会变成「用户倒欠我们钱」，
     * 那是另一个概念，不该混进「可退金额」。
     */
    const q = calcRefundable({ ...BASE, usedUsd: 1.5 });
    assert.equal(q.refundableUsd, 0);
    assert.equal(q.refundableCny, 0);
  });

  it("B-2 已用远超总额度（100 倍）也不为负", () => {
    const q = calcRefundable({ ...BASE, usedUsd: 100 });
    assert.equal(q.refundableUsd, 0);
    assert.ok(Object.is(q.refundableUsd, 0), "必须是 +0，不能是 -0");
  });
});

describe("C. 服务费为 0：公式自然退化（客单价模型）", () => {
  it("C-1 总实付 = 总额度（服务费 0）→ 可退 = 额度 × 未用比例", () => {
    /*
     * 客单价模型下：服务费恒为 0，总实付 = 客单价 = 总额度。
     * 公式不需要任何改动，这里钉住「退化后仍然正确」。
     * 1.0 × (1 − 0.3/1.0) = 0.7
     */
    const q = calcRefundable({ totalPaidUsd: 1.0, creditedUsd: 1.0, usedUsd: 0.3, rateUsdCny: 7.0 });
    assert.equal(q.refundableUsd, 0.7);
    /*
     * 人民币是 4.89 而不是 4.9：0.7 × 7.0 在浮点里是 4.8999999999999995，
     * 分位向下取整后落到 4.89。这是**有意的取舍**（直接砍，不做浮点噪声处理），
     * 已在 lib/refundQuote.ts 的 floorToCents 注释里写明。
     * 这条断言就是钉住那个取舍——哪天有人改成「先 round 再 floor」，这里会红。
     */
    assert.equal(q.refundableCny, 4.89);
  });

  it("C-2 服务费 0 与时，一分没用 = 全额退本金", () => {
    const q = calcRefundable({ totalPaidUsd: 1.0, creditedUsd: 1.0, usedUsd: 0, rateUsdCny: 7.0 });
    assert.equal(q.refundableUsd, 1.0);
    assert.equal(q.refundableCny, 7);
  });
});

describe("D. 非法输入一律拒绝（不除零、不静默）", () => {
  it("D-1 总额度为 0 → 错误，不除零", () => {
    const r = calcRefundableSafe({ ...BASE, creditedUsd: 0 });
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.reason.includes(REFUND_QUOTE_INVALID));
    // 抛异常版也必须抛，不能算出 Infinity
    assert.throws(() => calcRefundable({ ...BASE, creditedUsd: 0 }));
  });

  it("D-2 总额度为负 → 错误", () => {
    const r = calcRefundableSafe({ ...BASE, creditedUsd: -1 });
    assert.equal(r.ok, false);
  });

  it("D-3 汇率为 0 → 错误", () => {
    const r = calcRefundableSafe({ ...BASE, rateUsdCny: 0 });
    assert.equal(r.ok, false);
  });

  it("D-4 汇率为负 → 错误（不能算出负人民币）", () => {
    const r = calcRefundableSafe({ ...BASE, rateUsdCny: -7 });
    assert.equal(r.ok, false);
  });

  it("D-5 总实付为 0 或负 → 错误", () => {
    assert.equal(calcRefundableSafe({ ...BASE, totalPaidUsd: 0 }).ok, false);
    assert.equal(calcRefundableSafe({ ...BASE, totalPaidUsd: -1.1 }).ok, false);
  });

  it("D-6 已用额度为负 → 错误（不静默当 0）", () => {
    /*
     * 负数使用量说明上游数据有问题。静默当 0 会把数据错误藏起来，
     * 宁可报错让人看见。
     */
    const r = calcRefundableSafe({ ...BASE, usedUsd: -0.1 });
    assert.equal(r.ok, false);
  });

  it("D-7 NaN / Infinity 入参 → 错误", () => {
    for (const v of [NaN, Infinity, -Infinity]) {
      assert.equal(calcRefundableSafe({ ...BASE, totalPaidUsd: v }).ok, false, `totalPaidUsd=${v}`);
      assert.equal(calcRefundableSafe({ ...BASE, creditedUsd: v }).ok, false, `creditedUsd=${v}`);
      assert.equal(calcRefundableSafe({ ...BASE, usedUsd: v }).ok, false, `usedUsd=${v}`);
      assert.equal(calcRefundableSafe({ ...BASE, rateUsdCny: v }).ok, false, `rate=${v}`);
    }
  });
});

describe("E. 取整规则：分位向下取整", () => {
  it("E-1 0.676 元 → 0.67（砍掉，不四舍五入）", () => {
    /*
     * 用户点名的例子：计算得到 0.676，向下取整为 0.67。
     * 构造一个正好算出 0.676 的输入：
     * 可退实付 0.676 / rate 1 → 直接取整。
     * 用 rateUsdCny=1 让人民币等于美元，方便精确验证取整。
     */
    const q = calcRefundable({ totalPaidUsd: 0.676, creditedUsd: 1, usedUsd: 0, rateUsdCny: 1 });
    assert.equal(q.refundableCny, 0.67);
  });

  it("E-2 5.399 → 5.39（不是 5.40）", () => {
    const q = calcRefundable({ totalPaidUsd: 5.399, creditedUsd: 1, usedUsd: 0, rateUsdCny: 1 });
    assert.equal(q.refundableCny, 5.39);
  });

  it("E-3 整数金额不会被取整吃掉", () => {
    const q = calcRefundable({ totalPaidUsd: 10, creditedUsd: 10, usedUsd: 0, rateUsdCny: 1 });
    assert.equal(q.refundableCny, 10);
  });

  it("E-4 极小金额（不到一分）→ 0", () => {
    const q = calcRefundable({ totalPaidUsd: 0.001, creditedUsd: 1, usedUsd: 0, rateUsdCny: 1 });
    assert.equal(q.refundableCny, 0);
  });

  it("E-5 可退金额永远不超过总实付（不会退超过用户付的钱）", () => {
    /*
     * 这是这条链路最重要的不变式：不管怎么算，退给用户的钱不能多于他付的。
     * 扫一批组合，逐个检查。
     */
    for (const total of [1, 1.1, 5, 7.33, 100]) {
      for (const cred of [1, 2, 5, 100]) {
        for (const used of [0, 0.1, 0.5, 1, cred]) {
          for (const rate of [6.664, 7, 7.33]) {
            const q = calcRefundable({
              totalPaidUsd: total,
              creditedUsd: cred,
              usedUsd: used,
              rateUsdCny: rate,
            });
            assert.ok(
              q.refundableUsd <= total + 1e-9,
              `可退 ${q.refundableUsd} 超过了总实付 ${total}（cred=${cred} used=${used}）`,
            );
            assert.ok(q.refundableUsd >= 0, `可退 ${q.refundableUsd} 不能为负`);
          }
        }
      }
    }
  });
});

describe("F. 已退过的钱（多次退款）", () => {
  it("F-1 退过一次之后，还能退的金额要减掉已退部分", () => {
    /*
     * 充两笔共 C=2、P=2.2，用了 0.5，已退 0.825。
     * 毛额 = 2.2 × (1 − 0.5/2) = 1.65
     * 还能退 = 1.65 − 0.825 = 0.825
     *
     * 这条钉的是「已退从可退里减」这个口径。如果错误地从总额度里减
     * （C' = 2 − 0.825 = 1.175），会算出 2.2 × (1 − 0.5/1.175) ≈ 1.26，
     * 多退了将近一半——那是真金白银的损失。
     */
    const r = refundableNow({
      totalPaidUsd: 2.2,
      creditedUsd: 2,
      usedUsd: 0.5,
      refundedUsd: 0.825,
      rateUsdCny: 7,
    });
    /*
     * 用近似比较：0.825 在浮点里是 0.8250000000000002，
     * `assert.equal` 严格相等会红。人民币那个值取整后是精确的，可以严格比。
     */
    assert.ok(Math.abs(r.quote - 0.825) < 1e-9, `期望 0.825，实际 ${r.quote}`);
    // 0.825 × 7 = 5.775 → 分位向下取整 5.77
    assert.equal(r.cny, 5.77);
  });

  it("F-2 已退超过可退额 → 还能退 0，不出现负数", () => {
    const r = refundableNow({
      totalPaidUsd: 1.1,
      creditedUsd: 1,
      usedUsd: 0.5,
      refundedUsd: 0.8, // 毛额只有 0.55，已退 0.8 > 0.55
      rateUsdCny: 7,
    });
    assert.equal(r.quote, 0);
    assert.equal(r.cny, 0);
  });

  it("F-3 没退过 → 等于毛额", () => {
    const r = refundableNow({
      totalPaidUsd: 1.1,
      creditedUsd: 1,
      usedUsd: 0.3,
      refundedUsd: 0,
      rateUsdCny: 7,
    });
    assert.equal(r.quote, calcRefundable(BASE).refundableUsd);
  });

  it("F-4 已退金额为负（数据异常）→ 当 0，不凭空多出可退额度", () => {
    const r = refundableNow({
      totalPaidUsd: 1.1,
      creditedUsd: 1,
      usedUsd: 0.3,
      refundedUsd: -1,
      rateUsdCny: 7,
    });
    assert.equal(r.quote, calcRefundable(BASE).refundableUsd);
  });

  it("F-5 全部退完 → 还能退 0", () => {
    const gross = calcRefundable(BASE).refundableUsd;
    const r = refundableNow({ ...BASE, usedUsd: 0.3, refundedUsd: gross, rateUsdCny: 7 });
    assert.equal(r.quote, 0);
  });
});
