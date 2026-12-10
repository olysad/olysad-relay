import { NextRequest } from "next/server";
import { jsonError, requireApiUser, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { accountTotals } from "@/lib/accountTotals";
import { calcRefundableSafe, refundableNow } from "@/lib/refundQuote";

export const dynamic = "force-dynamic";

/**
 * 查一笔充值订单**现在还能退多少**：`GET /api/pay/orders/refund?rate=6.9`。
 *
 *   200 `{ refundableCny, refundableUsd, grossUsd, refundedUsd }`
 *
 * ## 这个接口**只算，不退**
 *
 * 它不碰订单状态、不调 Waffo、不写库。退款动作本身要等退款流程落地再做
 * （那涉及平台接口、幂等、状态流转，是另一件事）。
 * 现在只把「能退多少」算给用户看。
 *
 * ## 口径：账户级，不按笔
 *
 * 额度是共享池，分不清哪一笔订单用了多少。所以按账户整体比例算：
 *
 *   累计可退 = 总实付 × (1 − 已用 / 总额度)
 *   还能退   = 累计可退 − 已退金额
 *
 * 推导与「为什么已退要从可退里减、而不是从总额度里减」写在
 * `lib/accountTotals.ts` 的 `refundableNow` 注释里。
 *
 * ## 汇率由调用方传
 *
 * `?rate=` 是**退款时点汇率**，不给就返回 400 —— 不替调用方猜一个汇率，
 * 那会算出用户看到和实际退的不一样的数字。
 *
 * ## 限流
 *
 * 10 次/分钟：要扫用量表，是重查询，别让人刷。
 */
const REFUND_QUOTE_LIMIT = 10;

/** 汇率上限：防御性上界，超出说明传进来的不是正常汇率 */
const MAX_RATE = 1000;

function parseRate(raw: string | null): number | null {
  if (raw == null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= MAX_RATE ? n : null;
}

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const limit = hitRateLimit(`pay:refund-quote:${user.id}`, REFUND_QUOTE_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  const rate = parseRate(req.nextUrl.searchParams.get("rate"));
  if (rate == null) {
    return jsonError(400, "需要传入退款时点汇率 rate（正数）");
  }

  try {
    const totals = await accountTotals(user.id);

    /*
     * 公式在纯函数里算（`calcRefundable`），这里只负责取数。
     * 注意传参顺序和含义——`usedUsd` 用的是账户已用，不是某笔订单的用量。
     */
    const result = calcRefundableSafe({
      totalPaidUsd: totals.paidUsd,
      creditedUsd: totals.creditedUsd,
      usedUsd: totals.usedUsd,
      rateUsdCny: rate,
    });
    if (!result.ok) {
      // 账户还没充过值（总额度 0）之类：不是错误，只是「没有可退的」
      return Response.json({
        refundableCny: 0,
        refundableUsd: 0,
        grossUsd: 0,
        refundedUsd: totals.refundedUsd,
        note: result.reason,
      });
    }

    /*
     * 纯函数算出的 `refundableUsd` 是**累计可退**（还没减已退的钱）。
     * 「还能退」= 累计可退 − 已退，这一步用 `refundableNow()` 做，
     * 那里同时给出人民币口径——**取整只在纯函数里做一次**，
     * 路由不再自己 `Math.floor`，否则两处取整规则迟早对不上。
     */
    const { quote, cny } = refundableNow({
      totalPaidUsd: totals.paidUsd,
      creditedUsd: totals.creditedUsd,
      usedUsd: totals.usedUsd,
      refundedUsd: totals.refundedUsd,
      rateUsdCny: rate,
    });

    return Response.json({
      refundableCny: cny,
      refundableUsd: quote,
      grossUsd: result.quote.refundableUsd,
      refundedUsd: totals.refundedUsd,
    });
  } catch (e) {
    return serverError("计算可退金额失败", e);
  }
}
