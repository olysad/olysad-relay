import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiUser, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { buildPayUrl } from "@/lib/afdian";
import { getAfdianSettings } from "@/lib/settings";
import { listUnifiedOrders, ORDERS_PAGE_SIZE, type UnifiedOrder } from "@/lib/payOrders";

export const dynamic = "force-dynamic";

/**
 * 统一订单列表：`GET /api/pay/orders?page=1`。
 *
 *   200 `{ orders: UnifiedOrder[], total, page, page_size }`
 *
 * ## 这是**唯一的订单列表接口**，前端只认它
 *
 * 底下有两条渠道（爱发电 `relay_afdian_orders`、Waffo `relay_pay_orders`），
 * 合并逻辑在 `lib/payOrders.ts` 那层中介里。**页面不许再请求 `/api/pay/afdian/orders`**——
 * 那样就等于绕过中介，把「用户其实有两张表」这件事又漏回前端。
 * 旧的 `/api/pay/afdian/orders` GET 仍然保留，只给爱发电自己的下单流程用（建单前看状态），
 * 不再是列表页的数据源。
 *
 * ## 分页
 *
 * 跨两张表的分页由中介层做「各取够 → 合并排序 → 切页」，不是两表各自翻页再拼。
 * `page` 非正整数 → 400（不静默纠正成第 1 页：那会让前端分页状态和实际数据对不上）。
 *
 * ## 限流
 *
 * 30 次/分钟。列表是只读、且页面自己会拉，判据和单查一致。
 */
const LIST_LIMIT = 30;

function parsePage(raw: string | null): number | null {
  if (raw == null || raw.trim() === "") return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const limit = hitRateLimit(`pay:orders:${user.id}`, LIST_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  const page = parsePage(req.nextUrl.searchParams.get("page"));
  if (page == null) return badRequest("page 必须是正整数");

  try {
    const { orders, total } = await listUnifiedOrders(user.id, page);
    return Response.json({
      orders: await attachAfdianPayUrls(orders),
      total,
      page,
      page_size: ORDERS_PAGE_SIZE,
    });
  } catch (e) {
    return serverError("读取订单失败", e);
  }
}

/**
 * 给待支付的爱发电订单补 `pay_url`。
 *
 * 为什么在中介之外补：生成付款链接要读爱发电的渠道配置（`getAfdianSettings`）、
 * 用它的 `buildPayUrl` 拼——那是**爱发电那条线的职责**，不该塞进中介层。
 * 中介层只保证形状统一，不掺业务规则（见 `lib/payOrders.ts` 文件头第 2 条）。
 *
 * 失败只记日志、不把整个列表打成 500：列表是只读数据，宁可这几个按钮暂时没链接，
 * 也不能让用户连自己的订单都看不到。
 */
async function attachAfdianPayUrls(orders: UnifiedOrder[]): Promise<UnifiedOrder[]> {
  const pendingAfdian = orders.filter((o) => o.channel === "afdian" && o.status === "pending");
  if (!pendingAfdian.length) return orders;

  try {
    const settings = await getAfdianSettings();
    const creatorId = settings.userId;
    if (!settings.enabled || !creatorId) return orders;

    const payUrls = new Map<number, string>();
    for (const o of pendingAfdian) {
      payUrls.set(o.id, buildPayUrl(creatorId, o.amountCny, o.remark ?? o.orderNo));
    }
    return orders.map((o) =>
      payUrls.has(o.id) ? { ...o, payUrl: payUrls.get(o.id) ?? null } : o,
    );
  } catch (e) {
    console.error("[pay/orders] 生成爱发电付款页地址失败:", (e as Error).message);
    return orders;
  }
}
