import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { logAudit } from "@/lib/audit";
import { checkAndCreditOrder } from "@/lib/orderStore";
import { hitRateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

/**
 * 「我已支付」→ 主动查单并入账。
 *
 *   POST /api/pay/afdian/orders/<id>/check → { order, result }
 *   result: credited | pending | cancelled | expired | ignored
 *
 * 幂等由 orderStore.checkAndCreditOrder 保证（CAS 抢占 + quota 加额度），
 * 所以这里不需要防重复点击：用户连点、两个标签页同时点，都只会入账一次。
 * 限流只防「脚本狂刷爱发电查单接口」——每次调用都会打到爱发电，打太猛会被平台限。
 */

type Ctx = { params: Promise<{ id: string }> };

/** 查单 20 次/分钟：比下单轻，但每次都要出网查爱发电，别让人刷成攻击平台的中转 */
const CHECK_LIMIT = 20;
const CHECK_WINDOW_MS = 60_000;

/** 路径里的 [id]：只认正整数 */
async function orderId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 订单不存在 / 不属于本账号统一 404。
 *
 * 两种情况回同一句话、同一个状态码：如果分开回，别人就能拿 id 逐个试，
 * 从「404 不存在 / 403 不是你的」的差异里探出库里真实存在的订单号。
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
  return jsonError(500, "查单失败", msg);
}

export async function POST(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const id = await orderId(ctx);
  if (id == null) return badRequest("订单 id 不合法");

  const limit = hitRateLimit(`afdian:check:${user.id}`, CHECK_LIMIT, CHECK_WINDOW_MS);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  try {
    const { order, result } = await checkAndCreditOrder(user.id, id);
    // 只有真正入账才留痕；pending / cancelled 这些「没查到」不记，避免刷屏
    if (result === "credited") {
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
