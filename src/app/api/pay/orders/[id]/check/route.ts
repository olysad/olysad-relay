import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { logAudit } from "@/lib/audit";
import { getOrder, recheckOrder, type PayChannel } from "@/lib/payOrders";
import { hitRateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

/**
 * 「我已支付」→ 补查并入账（两条渠道共用这一个入口）。
 *
 *   POST /api/pay/orders/<id>/check?channel=afdian|waffo → { order, status, credited, message }
 *
 * 页面**只在两个地方**调它：
 *   1. 订单卡片展开区的「我已支付」；
 *   2. 付款弹窗里的「我已付款」。
 * 两条都是用户在说「我付了，帮我对一下账」，所以这里必须真的去核对，而不是改状态。
 *
 * ## 渠道为什么走查询串
 *
 * 与 `../cancel/route.ts` 同一个理由（两条渠道的 id 会撞；路径里不能既保持旧形状
 * 又同时表达渠道，Next 也不允许同级两个不同名动态段）。**缺失或非法一律 400**。
 *
 * ## cancelled 也能查
 *
 * 判定口径只有一份：`lib/payOrders.ts` 的 `canRecheck()`（pending / cancelled）。
 * `cancelled` 一定要能查：关闭弹窗（= 取消）和用户真正付款可能只差几秒，
 * 取消之后用户回来点「我已支付」必须还能把钱认回来，入账事务的 CAS 条件里含 cancelled。
 * **收窄这个集合等于吞掉已付的钱**，改之前先读 `docs/PAY.md`。
 *
 * ## 限流
 *
 * 20 次/分钟：比下单轻，但每次都要出网（爱发电查单 / Waffo 重跑入账事务），
 * 别让人刷成攻击平台的中转。
 */

type Ctx = { params: Promise<{ id: string }> };

const CHECK_LIMIT = 20;
const CHECK_WINDOW_MS = 60_000;

/** 路径里的 [id]：只认正整数 */
async function orderId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 查询串里的渠道：只认两个合法值，其余 null（调用方回 400） */
function parseChannel(raw: string | null): PayChannel | null {
  if (raw === "afdian" || raw === "waffo") return raw;
  return null;
}

/**
 * 订单不存在 / 不属于本账号统一 404（与 cancel 同一套：分开回等于给探测口子）。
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

  const channel = parseChannel(req.nextUrl.searchParams.get("channel"));
  if (!channel) return badRequest("channel 必须是 afdian 或 waffo");

  const limit = hitRateLimit(`pay:check:${user.id}`, CHECK_LIMIT, CHECK_WINDOW_MS);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  try {
    /*
     * 先取一次**调用前**的状态，只为审计用：判断这次有没有真的「翻」成已入账。
     *
     * 为什么要多读这一下：`RecheckResult.credited` 这个字段的含义随渠道不同——
     * 爱发电分支是 `status === "credited"`，即**当前状态**，不是「这次翻成功」。
     * 拿它当审计条件，用户对一张早就入账的单再点一次「我已支付」，
     * 就会往审计里塞一条「入账」，而账面什么都没发生，纯属噪音。
     * 先读状态只多一次便宜的库读，换来审计里每条都是真事件。
     */
    const before = await getOrder(user.id, channel, id);
    const { order, status, credited, message } = await recheckOrder(user.id, channel, id);
    const flippedToCredited = status === "credited" && before?.status !== "credited";
    // 只有真的翻成已入账才留痕；pending / cancelled 这些「没查到」、以及本来就已入账的重查都不记
    if (credited && flippedToCredited) {
      await logAudit({
        action: `${channel}.order_credited`,
        actor: { id: user.id, username: user.username },
        targetType: `${channel}_order`,
        targetId: order.orderNo,
        detail: {
          orderNo: order.orderNo,
          paidAmountCny: order.paidAmountCny,
          creditedUsd: order.creditedUsd,
        },
        req,
      });
    }
    return Response.json({ order, status, credited, message });
  } catch (e) {
    return orderError(e);
  }
}
