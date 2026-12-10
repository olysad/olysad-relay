/**
 * 公开定价页（/pricing）的价格计算与阶梯展示：**纯函数，无 IO**。
 *
 * ## 为什么要单独一个文件
 *
 * 页面要展示「几个代表金额实际要付多少人民币」。这段逻辑如果只写在 `page.tsx` 里，
 * 就没法单测（Next 的页面组件在纯 node 里跑不起来），而它是**直接给审核员和用户看的钱数**。
 * 算错一次的后果是「页面报价和收银台不一致」——正是审核会挑的那类问题。
 *
 * ## 硬约束：**不许出现第二条取整路径**
 *
 * `docs/future/WAFFO.md` 的「钱怎么算」写死了：全站只让 `calcQuote` 一个地方做取整。
 * 所以这里**只调用 `calcQuote`**，自己一行取整都不写；阶梯来自 `relay_settings`
 * （和 `/orders` 同一来源），汇率来自同一个 `fetchUsdCnyRate`。
 *
 * ## 汇率拿不到时
 *
 * 全部返回 `quote: null`，页面整体降级成「不显示可能过期的价格」。
 * **不要回落到写死的汇率**：一个过期的价格比没有价格更糟——审核员按它核价、
 * 用户按它付款，收银台却是另一个数。
 */
import type { Quote, ServiceFeeTier } from "../../lib/serviceFee";
import { calcQuote } from "../../lib/serviceFee";

/** 页面上展示的代表金额（美元本金）。覆盖三个阶梯区间，且是用户最常充的档位 */
export const SAMPLE_USD = [5, 10, 30, 50, 100] as const;

/**
 * 充值额度上下限（美元本金）。
 *
 * ⚠️ 必须和 `/orders` 页面里的 `AMOUNT_MIN` / `AMOUNT_MAX` 以及建单接口的
 * `USD_MIN` / `USD_MAX` 一致，否则定价页会写一个实际付不了的金额。
 * 由 `tests/pricing-page.test.ts` 钉住这三处。
 */
export const USD_MIN = 1;
export const USD_MAX = 1_000_000;

export interface SampleRow {
  usd: number;
  /** 汇率或阶梯不可用时为 null——**不伪造数字** */
  quote: Quote | null;
}

/**
 * 把阶梯表转成「每一档适用于哪个区间 + 费率百分比」的可读行。
 *
 * 只用于**显示**；真正的金额永远由 `calcQuote` 算，所以页面上的价格不可能和收银台对不上。
 * `rate` 的语义是「每 10 美元收多少美元」，所以百分比 = rate / 10 × 100。
 */
export function tierRows(tiers: ServiceFeeTier[]): Array<{ range: string; rate: string }> {
  return tiers.map((t, i) => {
    const next = i + 1 < tiers.length ? tiers[i + 1]!.from : null;
    const range = next === null ? `$${t.from.toFixed(2)} 以上` : `$${t.from.toFixed(2)} – $${next.toFixed(2)}`;
    const pct = (t.rate / 10) * 100;
    const pctText = Number.isInteger(pct) ? String(pct) : String(Number(pct.toFixed(2)));
    return { range, rate: `${pctText}%` };
  });
}

/**
 * 算代表金额的报价。
 *
 * 任何一项不可用（汇率 ≤ 0 / 阶梯为空）时**全部**返回 `quote: null`：
 * 不允许一半有价一半没价——那会让人误以为缺的那档是免费的。
 */
export function sampleQuotes(rate: number, tiers: ServiceFeeTier[]): SampleRow[] {
  const usable = Number.isFinite(rate) && rate > 0 && Array.isArray(tiers) && tiers.length > 0;
  return SAMPLE_USD.map((usd) => ({
    usd,
    quote: usable ? calcQuote(usd, rate, tiers) : null,
  }));
}
