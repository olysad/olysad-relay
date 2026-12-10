import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { getWaffoOrderByNo } from "@/lib/waffoOrders";

export const dynamic = "force-dynamic";

/**
 * 按本地单号查一笔 Waffo 订单的当前状态：`GET /api/pay/waffo/orders/<order_no>`。
 *
 * ## 为什么要这个接口（`/pay/success` 页面的唯一数据源）
 *
 * 收银台付完款会跳回 `successUrl`，URL 里**只有我们自己放进去的单号**。
 * 但「付没付成功」这件事**不能由 URL 参数判定**——任何人都能随手改 URL 参数，
 * 那不是凭据。真正的入账只有一个来源：**Waffo 的 Webhook**（验签通过、事务入账、
 * 订单行 `status` 变成 `credited`）。所以成功页只做一件事：
 * 拿单号轮询这个接口，把**库里的真实状态**念给用户听。
 *
 * 返回的 `status` 就是库里那一列的四态，页面据此说：
 *   - `pending`    → 「等待支付结果，到账后自动开通」
 *   - `credited`   → 「已到账」
 *   - `cancelled`  → 「这笔订单已失效」
 *   - `unexpected` → 「这笔订单异常，需联系客服」（状态定义见 docs/ref/schema.md）
 * 页面**不自己推断**任何东西，也不在 pending 时就恭喜用户。
 *
 * ## 归属
 *
 * 必须登录（`requireApiUser`），且查询条件带 `user_id`——别人的单号查出来是 404，
 * 不泄露金额、会话号、收银台地址。单号本身虽然是随机 16 位、不好猜，
 * 但「猜不到」不能当成权限模型。
 *
 * ## 限流
 *
 * 轮询是高频读，给 30 次/分钟：正常轮询（几秒一次、最多一两分钟）够用，
 * 脚本刷也打不穿。比建单的 10 次/分宽松，因为这是只读、且页面自己就会打。
 */
const READ_LIMIT = 30;

/**
 * 单号格式校验放在 lib（`WAFFO_ORDER_NO_RE`），这里只是提前挡掉明显不是单号的输入，
 * 省一次查库。**真正的防越权靠 user_id 条件**，不是靠这个正则。
 */
const ORDER_NO_RE = /^WAF-[A-HJ-NP-Z2-9]{16}$/;

export async function GET(req: NextRequest, ctx: { params: Promise<{ orderNo: string }> }) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const limit = hitRateLimit(`waffo:read:${user.id}`, READ_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  // Next 15：params 是 Promise（动态路由参数必须 await，不 await 拿到的是 Promise 对象）
  const { orderNo } = await ctx.params;
  const no = (orderNo ?? "").trim();
  if (!ORDER_NO_RE.test(no)) return badRequest("订单号格式不对");

  try {
    const order = await getWaffoOrderByNo(user.id, no);
    if (!order) {
      // 不存在 / 不属于当前账号 —— 两种情况回同一个 404，不区分
      return jsonError(404, "订单不存在");
    }
    return Response.json({ order });
  } catch (e) {
    return serverError("读取订单失败", e);
  }
}
