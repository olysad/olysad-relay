import { NextRequest } from "next/server";
import { buildPayUrl } from "@/lib/afdian";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { createOrder, listOrders } from "@/lib/orderStore";
import { hitRateLimit } from "@/lib/ratelimit";
import { getAfdianSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 我的充值订单：下单 + 列表。
 *
 *   POST { amount_cny: number } → { order, pay_url }
 *   GET  ?page=1               → { orders, total, page, page_size }
 *
 * 为什么 GET 里顺手给每笔**待支付**订单拼一个 pay_url（OrderView 契约里没有这个字段）：
 * 列表页的「打开付款页」按钮不能为了拿链接再去建一单——那会多出一笔待支付订单，
 * 用户点两次就多两笔。金额、归户码（remark）都在订单行里，用当前配置现拼是幂等的，
 * 所以直接在响应里附上（加法式字段，老的调用方无视即可）。
 * 配置被关掉 / 没配好时给 null，页面会禁用按钮并说明，不会拿一个假链接去跳。
 *
 * 限流只加在 POST：建单要写库 + 调汇率接口；GET 是只读列表，刷新和翻页本来就会频繁用。
 */

/** 每页 20 笔，和 lib/orderStore.ts 的 listOrders 内部一致 */
const PAGE_SIZE = 20;
/** 爱发电自定义金额上限 ¥30000（实测记录见 docs/V2/AFDIAN.md）
 *  下限 ¥10：低于 10 元的充值换算成额度太少，查单/对账成本不成比例（2026-12 定） */
const AMOUNT_MIN = 10;
const AMOUNT_MAX = 30000;
/** 建单 10 次/分钟：正常用户点不了这么快，防止脚本刷库 */
const CREATE_LIMIT = 10;

/**
 * 解析 ?page。
 * 缺省 / 空串 → 1；只认正整数；"0"、"-1"、"abc"、"1.5" → null（调用方回 400）。
 * 不做「自动纠正成第 1 页」：静默纠正会让前端分页状态和实际数据对不上。
 */
function parsePage(raw: string | null): number | null {
  if (raw == null || raw.trim() === "") return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const page = parsePage(req.nextUrl.searchParams.get("page"));
  if (page == null) return badRequest("page 必须是正整数");

  try {
    const { orders, total } = await listOrders(user.id, page);

    // 待支付订单补 pay_url（见文件头说明）。
    // 读配置 / 拼链接失败只记日志、不把整个列表打成 500：列表本身是只读数据，
    // 宁可这几个按钮暂时拿不到链接，也不能让用户连自己的订单都看不到。
    const payUrls = new Map<number, string>();
    if (orders.some((o) => o.status === "pending")) {
      try {
        const settings = await getAfdianSettings();
        const creatorId = settings.userId;
        if (settings.enabled && creatorId) {
          for (const o of orders) {
            if (o.status === "pending") payUrls.set(o.id, buildPayUrl(creatorId, o.amountCny, o.remark));
          }
        }
      } catch (e) {
        console.error("[pay/afdian/orders] 生成付款页地址失败:", (e as Error).message);
      }
    }

    return Response.json({
      orders: orders.map((o) => ({ ...o, pay_url: payUrls.get(o.id) ?? null })),
      total,
      page,
      page_size: PAGE_SIZE,
    });
  } catch (e) {
    return jsonError(500, "读取订单失败", (e as Error).message);
  }
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  // 先限流再解析 body：被刷的时候连 JSON 解析都不做，少一步开销
  const limit = hitRateLimit(`afdian:create:${user.id}`, CREATE_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `操作太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  let body: { amount_cny?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  // 只接受 number / 数字字符串：Number(true) 会变 1、Number([]) 会变 0，
  // 直接 Number() 会把「传错类型」悄悄当成合法金额，这里先把类型卡住。
  const raw = body?.amount_cny;
  const amount =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(amount) || amount < AMOUNT_MIN || amount > AMOUNT_MAX) {
    return badRequest(`金额必须在 ${AMOUNT_MIN}–${AMOUNT_MAX} 元之间`);
  }
  // 归一化到分：人民币最小单位是分，多出来的小数在爱发电付款页会被截掉。
  // 路由层先取整，订单行里存的就是用户看到并实际付的金额，后面换算不会差出分。
  const normalized = Math.round(amount * 100) / 100;

  try {
    const { order, payUrl } = await createOrder(user.id, normalized);
    return Response.json({ order, pay_url: payUrl });
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    // 「充值未启用 / 未配置」：T1 约定这类错误消息里带 afdian，
    // 单独映射成 403，让页面显示「未开启充值」而不是笼统的服务器错误。
    if (msg.toLowerCase().includes("afdian")) {
      return jsonError(403, "充值未启用", msg);
    }
    return jsonError(500, "创建订单失败", msg);
  }
}
