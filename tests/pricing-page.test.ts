/**
 * 公开定价页（/pricing）的契约测试。
 *
 * ## 这页为什么值得单独钉
 *
 * 它是 Waffo KYB 审核的硬性要求（免登录、定价完整），而且是**用户真会照着付款的页面**。
 * 两类错误都不会被编译器和现有测试发现：
 *  1. 页面写了一个**实际付不了**的金额（和 `/orders` 的上下限不一致）；
 *  2. 价格不是从 `calcQuote` 算的，而是自己拍了一个数——改费率后就与收银台对不上。
 *
 * ## 断言「结果」，不是「账面」
 *
 * 真调 `sampleQuotes()` / `tierRows()`，拿真实阶梯算一遍，
 * 对比 `calcQuote()` 的返回值：改坏一处取整就会红。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SAMPLE_USD, USD_MAX, USD_MIN, sampleQuotes, tierRows } from "../src/app/pricing/quote";
import { DEFAULT_SERVICE_FEE_TIERS, calcQuote } from "../src/lib/serviceFee";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf-8");

describe("定价页：免登录可访问", () => {
  const page = read("src/app/pricing/page.tsx");

  it("不打门（不 requireUser、不 redirect 到登录）", () => {
    // 查 import 与调用，不查注释文字：注释里为了讲规矩会提到 requireUser 这个名字
    assert.doesNotMatch(page, /import[^;]*\brequireUser\b/);
    assert.doesNotMatch(page, /await\s+requireUser/);
    assert.doesNotMatch(page, /redirect\(\s*["'`]\/login/);
  });

  it("是动态渲染（要读费率和汇率），但不依赖会话", () => {
    assert.match(page, /export const dynamic = "force-dynamic"/);
    assert.doesNotMatch(page, /currentUser|requireApiUser/);
  });
});

describe("定价页：价格必须来自 calcQuote，不许有第二条算法", () => {
  const rate = 6.6744;

  it("每个代表金额都等于 calcQuote 的结果（逐字段比）", () => {
    const rows = sampleQuotes(rate, DEFAULT_SERVICE_FEE_TIERS);
    for (const r of rows) {
      assert.ok(r.quote, `$${r.usd} 应该有报价`);
      const expected = calcQuote(r.usd, rate, DEFAULT_SERVICE_FEE_TIERS);
      assert.deepEqual(r.quote, expected, `$${r.usd} 的报价和 calcQuote 不一致`);
    }
  });

  it("页面源码里没有自己写的取整（Math.round / toFixed(2) 用在金额上）", () => {
    const quoteSrc = read("src/app/pricing/quote.ts");
    assert.doesNotMatch(quoteSrc, /Math\.round/, "取整只许在 calcQuote 里做");
    // 页面只负责格式化显示，不许再乘一遍汇率
    const pageSrc = read("src/app/pricing/page.tsx");
    assert.doesNotMatch(pageSrc, /\*\s*rate\b/, "页面不许自己乘汇率算钱");
  });

  it("汇率不可用时全部降级为 null，不给半套价格", () => {
    for (const bad of [0, -1, Number.NaN]) {
      const rows = sampleQuotes(bad, DEFAULT_SERVICE_FEE_TIERS);
      assert.equal(
        rows.every((r) => r.quote === null),
        true,
        `rate=${bad} 时不该有任何价格`,
      );
    }
  });

  it("阶梯为空时同样全部降级（不把「没配」当成免费）", () => {
    const rows = sampleQuotes(rate, []);
    assert.equal(rows.every((r) => r.quote === null), true);
  });
});

describe("定价页：金额上下限必须和充值页一致", () => {
  it("USD_MIN / USD_MAX 与 /orders 页面和建单接口相同", () => {
    const ordersPage = read("src/app/orders/page.tsx");
    const minM = ordersPage.match(/const AMOUNT_MIN = ([\d_]+);/);
    const maxM = ordersPage.match(/const AMOUNT_MAX = ([\d_]+);/);
    assert.ok(minM && maxM, "orders/page.tsx 里找不到 AMOUNT_MIN / AMOUNT_MAX");
    assert.equal(USD_MIN, Number(minM[1].replace(/_/g, "")), "定价页最低金额与充值页不一致");
    assert.equal(USD_MAX, Number(maxM[1].replace(/_/g, "")), "定价页最高金额与充值页不一致");

    const ordersRoute = read("src/app/api/pay/afdian/orders/route.ts");
    const rMin = ordersRoute.match(/const USD_MIN = ([\d_]+);/);
    const rMax = ordersRoute.match(/const USD_MAX = ([\d_]+);/);
    assert.ok(rMin && rMax, "建单接口里找不到 USD_MIN / USD_MAX");
    assert.equal(USD_MIN, Number(rMin[1].replace(/_/g, "")));
    assert.equal(USD_MAX, Number(rMax[1].replace(/_/g, "")));
  });

  it("代表金额都落在合法区间内", () => {
    for (const usd of SAMPLE_USD) {
      assert.ok(usd >= USD_MIN && usd <= USD_MAX, `$${usd} 不在 ${USD_MIN}–${USD_MAX} 之间`);
    }
  });
});

describe("定价页：阶梯表的展示不骗人", () => {
  it("默认阶梯显示为三段，费率换算成百分比", () => {
    const rows = tierRows(DEFAULT_SERVICE_FEE_TIERS);
    assert.equal(rows.length, 3);
    // 默认阶梯：0 起 1.0/10 = 10%；10 起 0.8/10 = 8%；30 起 0.5/10 = 5%
    assert.equal(rows[0].rate, "10%");
    assert.equal(rows[1].rate, "8%");
    assert.equal(rows[2].rate, "5%");
    assert.equal(rows[0].range, "$0.00 – $10.00");
    assert.equal(rows[2].range, "$30.00 以上");
  });

  it("单段阶梯也不会崩", () => {
    const rows = tierRows([{ from: 0, rate: 1 }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].range, "$0.00 以上");
  });

  it("分段累进的示例与实现一致：充 $30 服务费 $2.60", () => {
    // 页面上那句「充 $30：$10×10% + $20×8% = $1.00 + $1.60 = $2.60」
    const q = calcQuote(30, 1, DEFAULT_SERVICE_FEE_TIERS);
    assert.equal(q.fee, 2.6);
  });
});
