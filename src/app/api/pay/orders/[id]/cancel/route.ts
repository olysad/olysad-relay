import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { logAudit } from "@/lib/audit";
import { cancelOrder, getOrder, type PayChannel } from "@/lib/payOrders";
import { hitRateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

/**
 * 取消一笔充值订单（两条渠道共用这一个入口）。
 *
 *   POST /api/pay/orders/<id>/cancel?channel=afdian|waffo → { order, result }
 *   result: cancelled | credited | not_available
 *
 * ## 为什么 channel 走查询串，不放进路径
 *
 * 两条渠道的 `id` 是**各自表的主键，数字会撞**，路径里只给 id 会取消到另一条渠道的单——
 * 这在钱上是不可接受的。但把渠道做成路径段（`/pay/orders/<channel>/<id>/cancel`）会撞上
 * Next 的两条硬约束：
 *   1. 同一层级不能有两个不同名的动态段（`/pay/waffo/orders/[orderNo]` 与
 *      `/pay/orders/[channel]/...` 在 `pay/` 下面就是 `waffo` vs `[channel]`，构建会报
 *      `different slug names for the same dynamic path`）；
 *   2. 同一个动态段下面只能拼静态子段（`/<channel>/<id>/cancel` 要求 `[channel]` 下先出现
 *      `[id]` 再出现静态 `cancel`，等于动态段后接动态段）。
 * 所以路径保持只有 `[id]` 一段（这是旧爱发电取消路由的形状，本次扩展而来），
 * 渠道用查询串明确给出。**缺失或非法一律 400，不猜默认值**——猜错就是取消错单。
 *
 * ## 语义：点幂等，且「先查单再取消」
 *
 * 用户关闭付款弹窗（右上角 ×）就是取消，所以这个接口**必须**保持
 * `lib/payOrders.ts` 的 `cancelOrder` 那套规则：
 *   - 爱发电：去平台查单，查到已付 → 先入账，回 `credited`，单子不会被标取消；
 *   - Waffo：查有没有入账事件（Waffo 没有查单接口），有 → 补入账，回 `credited`；
 *   - 都没有 → CAS 把 pending 改成 cancelled，回 `cancelled`；
 *   - 状态已经是别的（已被并发入账 / 已取消）→ 重读回真实状态，`credited` / `not_available`。
 *
 * **cancelled 不是死态**：入账事务的 CAS 条件里含 cancelled，所以取消之后用户回来点
 * 「我已支付」仍然能补查入账。这一点是刻意的，见 `docs/PAY.md` 与
 * `lib/orderStore.ts` 里 `creditPaidOrder` 的注释，**不要因为「取消是终态」而收窄它**。
 *
 * ## 限流与审计
 *
 * 20 次/分钟，和「我已支付」同一档：每次都要出网查一次平台（爱发电查单 / Waffo 读事件），
 * 打太猛会被平台限流，也会变成脚本放大器。
 * 审计按渠道分开记（`afdian.order_cancelled` / `waffo.order_cancelled`）：
 * 渠道是审计里最先要看的一维，合并成一个动作会让没写 detail 的调用分不清来源。
 */

type Ctx = { params: Promise<{ id: string }> };

/** 取消也要先查一次平台，和 check 用同一档限流 */
const CANCEL_LIMIT = 20;
const CANCEL_WINDOW_MS = 60_000;

/** 路径里的 [id]：只认正整数 */
async function orderId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 查询串里的渠道：只认卡片列表实际会出现的两个值，其余一律 null（调用方回 400） */
function parseChannel(raw: string | null): PayChannel | null {
  if (raw === "afdian" || raw === "waffo") return raw;
  return null;
}

/**
 * 订单不存在 / 不属于本账号统一 404。
 *
 * 无论「没有这笔」还是「不是你的」，回同一句话：分开回等于给了探测订单号的口子。
 * `orderStore` 与 `waffoOrders` 在这两种情况下抛的错误消息里带「不存在」/「not found」。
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

  const channel = parseChannel(req.nextUrl.searchParams.get("channel"));
  if (!channel) return badRequest("channel 必须是 afdian 或 waffo");

  const limit = hitRateLimit(`pay:cancel:${user.id}`, CANCEL_LIMIT, CANCEL_WINDOW_MS);
  if (!limit.allowed) {
    return jsonError(429, `操作太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  try {
    /*
     * 先取一次**调用前**的状态，只为审计用（与 check 路由同一个理由）。
     *
     * `cancelOrder` 对一张**本来就已入账**的单会回 `result === "credited"`——
     * 那是「查单发现早就到账了」，不是「这次操作让它到账」。照着 result 记审计，
     * 用户关窗口时点出一次假「入账」日志。真正该记的是：
     *   - cancelled：状态从 pending 变成已取消（这是一次真实的状态变更）；
     *   - credited：**调用前还不是 credited**，这次查单才翻过去。
     */
    const before = await getOrder(user.id, channel, id);
    const { order, result } = await cancelOrder(user.id, channel, id);
    const flippedToCredited = result === "credited" && before?.status !== "credited";
    // 只有状态真的变了才留痕：not_available（并发 / 已被别人改过）不记，避免刷屏
    if (result === "cancelled" || flippedToCredited) {
      await logAudit({
        action: result === "cancelled" ? `${channel}.order_cancelled` : `${channel}.order_credited`,
        actor: { id: user.id, username: user.username },
        targetType: `${channel}_order`,
        targetId: order?.orderNo ?? String(id),
        detail: {
          orderNo: order?.orderNo ?? null,
          amountCny: order?.amountCny ?? null,
          usdAmount: order?.usdAmount ?? null,
        },
        req,
      });
    }
    return Response.json({ order, result });
  } catch (e) {
    return orderError(e);
  }
}
