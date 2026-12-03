import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { logAudit } from "@/lib/audit";
import { cancelOrder } from "@/lib/orderStore";
import { hitRateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

/**
 * 取消待支付订单。
 *
 *   POST /api/pay/afdian/orders/<id>/cancel → { order, result }
 *   result: cancelled | credited | not_available
 *
 * 服务端会**先查单再取消**（orderStore.cancelOrder）：用户可能已经在爱发电付了钱，
 * 只是还没点「我已支付」。所以这里的语义不是「直接改状态」——
 *   - 查到已支付 → 先入账，回 credited（不能取消）；
 *   - 查不到 → CAS 改 cancelled；状态已变（别人刚入账 / 已过期）→ not_available。
 * 页面上的 confirm 文案要照着这个语义写，不能让用户以为点了就立刻取消。
 */

type Ctx = { params: Promise<{ id: string }> };

/** 取消也要先查一次爱发电，和 check 用同一档限流 */
const CANCEL_LIMIT = 20;
const CANCEL_WINDOW_MS = 60_000;

/** 路径里的 [id]：只认正整数 */
async function orderId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 订单不存在 / 不属于本账号统一 404。
 *
 * 无论「没有这笔」还是「不是你的」，回同一句话：分开回等于给了探测订单号的口子。
 * T1 的 orderStore 在这两种情况下抛的错误消息里带「不存在」/「not found」。
 */
function orderError(e: unknown): Response {
  const msg = (e as Error)?.message ?? String(e);
  const low = msg.toLowerCase();
  if (
    msg.includes("不存在") ||
    msg.includes("不属于") ||
    msg.includes("找不到") ||
    low.includes("not found") ||
    low.includes("not_found")
  ) {
    return jsonError(404, "订单不存在");
  }
  return jsonError(500, "取消失败", msg);
}

export async function POST(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const id = await orderId(ctx);
  if (id == null) return badRequest("订单 id 不合法");

  const limit = hitRateLimit(`afdian:cancel:${user.id}`, CANCEL_LIMIT, CANCEL_WINDOW_MS);
  if (!limit.allowed) {
    return jsonError(429, `操作太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  try {
    const { order, result } = await cancelOrder(user.id, id);
    if (result === "cancelled") {
      await logAudit({
        action: "afdian.order_cancelled",
        actor: { id: user.id, username: user.username },
        targetType: "afdian_order",
        targetId: order.orderNo,
        detail: { orderNo: order.orderNo, amountCny: order.amountCny, usdAmount: order.usdAmount },
        req,
      });
    } else if (result === "credited") {
      // 取消前查单发现已经付了款：按入账处理，和 check 入账同一种动作
      await logAudit({
        action: "afdian.order_credited",
        actor: { id: user.id, username: user.username },
        targetType: "afdian_order",
        targetId: order.orderNo,
        detail: {
          orderNo: order.orderNo,
          paidAmountCny: order.paidAmountCny,
          creditedUsd: order.creditedUsd,
          outTradeNo: order.outTradeNo,
        },
        req,
      });
    }
    return Response.json({ order, result });
  } catch (e) {
    return orderError(e);
  }
}
