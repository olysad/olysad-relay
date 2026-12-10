import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { createWaffoOrder, parseUsdAmount } from "@/lib/waffoOrders";

export const dynamic = "force-dynamic";

/**
 * Waffo 充值下单：`POST /api/pay/waffo/orders`。
 *
 *   POST { usd_amount: number } → { order, checkout_url }
 *
 * 2026-12-10 新增（W2 第一步）。和爱发电那条 `/api/pay/afdian/orders` 的区别：
 *
 *   - 用户输入的还是**目标美元本金**，但金额由服务端算好后塞进 `priceSnapshot`，
 *     用户**改不了**；付款完靠 Webhook 入账，**没有「我已支付」这个按钮**；
 *   - 回的是收银台地址 `checkout_url`，前端必须用 `window.location.href` 或 `<a>` 跳
 *     （`window.open` 在 Safari / 移动端会被拦，这是实测过的坑）；
 *   - 不做 `GET` 列表：订单页那一步（`/orders` 的渠道开关与 Waffo 分支）是另一块，
 *     本文件只管「下单」这一条链，避免和别人的写域撞上。
 *
 * ## 状态码
 *
 * | 状态码 | 什么时候 |
 * | --- | --- |
 * | `400` | body 不是合法 JSON / `usd_amount` 越界或类型不对 |
 * | `401` | 没登录 |
 * | `403` | 渠道没开（`waffo_channel_mode=off`）或凭据没配齐 |
 * | `429` | 建单限流（10 次/分钟，和爱发电一致） |
 * | `500` | 查汇率 / 写库这类内部失败 |
 * | `502` | **订单已落库但 Waffo 建会话失败**——带可读原因，订单保留 pending |
 *
 * ## 为什么 Waffo 失败要单独 502 而不是 500
 *
 * 这两种失败的处置完全不同：500 是我们自己的问题（汇率源挂了、库写不进），
 * 502 是**对方**的问题（平台 5xx、密钥被拒、商品没开通）。而且 502 时订单已经在
 * 本地留下了一条 pending 行，用户可以稍后对**同一行**重试，不会多出废单——
 * 前端据此把提示写成「收银台暂时打不开，订单已保存」比笼统的「服务器错误」有用。
 *
 * ## 审计
 *
 * 建单成功后记一条 `waffo.order_created`（`lib/audit.ts` 里已登记该 action）。
 * 和爱发电那条一样，只记单号 / 金额 / 汇率快照 / 环境，**不记任何凭据**。
 * 入账那条 `waffo.order_credited` 由 Webhook 那一侧（task-2）产生，不在这里凑。
 */

/** 建单 10 次/分钟：正常用户点不了这么快，防止脚本刷库（和爱发电同口径） */
const CREATE_LIMIT = 10;

/**
 * 把 `createWaffoOrder` 抛出来的错误映射成状态码。
 *
 * 判据是**错误消息里的标记词**，不是错误类型：`waffoOrders` 里的错误都由中文话术
 * 拼出来、没有自定义 Error 类（和 `orderStore.ts` 那套保持一致）。标记词集中在这里，
 * 改任一侧的话术都要看这张表。
 */
function errorResponse(e: unknown): Response {
  const msg = (e as Error)?.message ?? String(e);

  // 渠道没开 / 凭据没配齐：话术里带 "waffo"（和爱发电路由用 "afdian" 判 403 是同款约定）
  if (/waffo/i.test(msg) && /未配置|未开启|缺少/.test(msg)) {
    return jsonError(403, "充值未开启", msg);
  }
  // 建会话失败：订单已落库、保留 pending（见 createWaffoOrder 的失败语义）
  if (/创建收银台失败|Waffo 建会话/.test(msg)) {
    return jsonError(502, "收银台暂时打不开（订单已保存，可稍后重试）", msg);
  }
  // 参数问题：额度越界 / 应付金额算不出来（后者多半是阶梯配坏了，但用户改输入也没用，
  // 仍然按 400 回，让页面把原因原样显示出来）
  if (/充值额度|不合法|必须|算不出来|不能再去支付|请重新下单/.test(msg)) {
    return badRequest(msg);
  }
  return jsonError(500, "创建订单失败", msg);
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  // 先限流再解析 body：被刷的时候连 JSON 解析都不做（和爱发电一致）
  const limit = hitRateLimit(`waffo:create:${user.id}`, CREATE_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `操作太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  let body: { usd_amount?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  /*
   * 只认 `usd_amount`（**目标本金，美元**）。
   *
   * 类型校验放在 `parseUsdAmount` 里，和 lib 层共用一份规则：这里再写一遍
   * `Number()` 转换，两处迟早会不一致（`Number(true)===1`、`Number([])===0`
   * 这类「传错类型被当成合法额度」的坑只该在一个地方堵）。
   */
  let usd: number;
  try {
    usd = parseUsdAmount(body?.usd_amount);
  } catch (e) {
    return badRequest((e as Error).message);
  }

  try {
    const { order, checkoutUrl } = await createWaffoOrder(user.id, usd);
    /*
     * 建单留痕：谁、充多少、应付多少、汇率快照多少（**不记任何凭据**）。
     *
     * `logAudit` 自己全 try/catch、写失败只 `console.error`（见 lib/audit.ts），
     * 所以这里**不 await 它的结果做判断**：审计是旁路，不能因为它把已经成功的下单打成失败。
     * 但也不能不 await 就返回——Vercel 的 lambda 在响应返回后可能被冻结，
     * 不 await 的写库 promise 有概率写不进去。所以 await 它，只是不看结果。
     */
    await logAudit({
      action: "waffo.order_created",
      actor: { id: user.id, username: user.username },
      targetType: "waffo_order",
      targetId: order.orderNo,
      detail: {
        orderNo: order.orderNo,
        usdAmount: order.usdAmount,
        feeUsd: order.feeUsd,
        amountCny: order.amountCny,
        rateUsdCny: order.rateUsdCny,
        // 环境必须进审计：test / prod 的钱性质完全不同，事后查账第一眼看这个
        environment: order.environment,
      },
      req,
    });
    return Response.json({ order, checkout_url: checkoutUrl });
  } catch (e) {
    return errorResponse(e);
  }
}
