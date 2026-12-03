import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { logAudit } from "@/lib/audit";
import { deleteOrder } from "@/lib/orderStore";
import { hitRateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

/**
 * 删除订单（只能删自己的）。
 *
 *   DELETE /api/pay/afdian/orders/<id> → { result, order }
 *   result: deleted | credited | not_allowed
 *
 * 规则（见 lib/orderStore.ts 的 deleteOrder）：
 *   - **credited 不能删**（对账依据）；
 *   - cancelled / expired / ignored 可以删；
 *   - pending 删除 = 先取消、再删除；
 *   - **删前先查单**：这几种状态都可能其实已经付过款（晚付款、取消竞态），
 *     直接删记录会让钱永远无法入账；查到已付款会先按正常路径入账，返回 credited。
 *
 * 删除成功写 `afdian.order_deleted`；删除时发现已付款并入了账，写 `afdian.order_credited`。
 * 两条都是旁路记录，写失败不影响删除结果（见 lib/audit.ts）。
 */

type Ctx = { params: Promise<{ id: string }> };

/** 删除也要先查一次爱发电，和 check / cancel 同一档限流 */
const DELETE_LIMIT = 20;
const DELETE_WINDOW_MS = 60_000;

/** 路径里的 [id]：只认正整数 */
async function orderId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 订单不存在 / 不属于本账号统一 404。
 *
 * 两种情况的响应必须一致：分开回等于给了按 id 探测别人订单的口子。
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
  return jsonError(500, "删除失败", msg);
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const id = await orderId(ctx);
  if (id == null) return badRequest("订单 id 不合法");

  const limit = hitRateLimit(`afdian:delete:${user.id}`, DELETE_LIMIT, DELETE_WINDOW_MS);
  if (!limit.allowed) {
    return jsonError(429, `操作太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  try {
    const { order, result } = await deleteOrder(user.id, id);

    if (result === "deleted") {
      await logAudit({
        action: "afdian.order_deleted",
        actor: { id: user.id, username: user.username },
        targetType: "afdian_order",
        targetId: order?.orderNo ?? String(id),
        detail: {
          orderNo: order?.orderNo,
          prevStatus: order?.status,
          usdAmount: order?.usdAmount,
          amountCny: order?.amountCny,
        },
        req,
      });
      // 订单行已经没了，回 null；result 说明一切
      return Response.json({ result, order: null });
    }

    if (result === "credited" && order) {
      // 删除时才发现其实已付款：这笔入账了，留痕（和 check 入账同一种动作）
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

    return Response.json({ result, order });
  } catch (e) {
    return orderError(e);
  }
}
