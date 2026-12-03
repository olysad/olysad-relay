import { NextRequest } from "next/server";
import { buildPayUrl } from "@/lib/afdian";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { createOrder, listOrders } from "@/lib/orderStore";
import { logAudit } from "@/lib/audit";
import { hitRateLimit } from "@/lib/ratelimit";
import { getAfdianSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 我的充值订单：下单 + 列表。
 *
 *   POST { usd_amount: number } → { order, pay_url }
 *   GET  ?page=1                → { orders, total, page, page_size }
 *
 * 口径（2026-12 改）：用户输入**目标美元额度**，服务费按后台配的阶梯分段累进
 * （美元），(本金 + 服务费) × 实时汇率 = 应付人民币，付款页预填人民币金额。
 * 为什么改成这个方向：V1 让用户直接输入人民币，到账按实付人民币倒推美元，
 * 服务费阶梯没有进链路，金额和用户预期对不上（多付了也不多给额度）。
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
/** 充值额度下限 1 美元；上限与 lib/serviceFee.ts 的 MAX_AMOUNT 对齐（超过基本是输错） */
const USD_MIN = 1;
const USD_MAX = 1_000_000;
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

  let body: { usd_amount?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  // 只认 usd_amount。**不兼容旧的 amount_cny**：旧字段是人民币、新字段是美元，
  // 把旧值当美元用会让金额差约 7 倍（或者反过来吞钱），宁可直接 400 逼客户端升级。
  // 类型上只收 number / 数字字符串：Number(true) 会变 1、Number([]) 会变 0，
  // 直接 Number() 会把「传错类型」悄悄当成合法额度，这里先把类型卡住。
  const rawUsd = body?.usd_amount;
  const usd =
    typeof rawUsd === "number"
      ? rawUsd
      : typeof rawUsd === "string" && rawUsd.trim() !== ""
        ? Number(rawUsd)
        : NaN;
  if (!Number.isFinite(usd) || usd < USD_MIN || usd > USD_MAX) {
    return badRequest(`充值额度必须在 ${USD_MIN}–${USD_MAX} 美元之间`);
  }

  try {
    const { order, payUrl } = await createOrder(user.id, usd);
    // 充值订单创建留痕：谁、充多少、应付多少、汇率快照多少（不记任何凭据）
    await logAudit({
      action: "afdian.order_created",
      actor: { id: user.id, username: user.username },
      targetType: "afdian_order",
      targetId: order.orderNo,
      detail: {
        orderNo: order.orderNo,
        usdAmount: order.usdAmount,
        feeUsd: order.feeUsd,
        amountCny: order.amountCny,
        rateUsdCny: order.rateUsdCny,
      },
      req,
    });
    return Response.json({ order, pay_url: payUrl });
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    // 「充值未启用 / 未配置」：T1 约定这类错误消息里带 afdian，
    // 单独映射成 403，让页面显示「未开启充值」而不是笼统的服务器错误。
    if (msg.toLowerCase().includes("afdian")) {
      return jsonError(403, "充值未启用", msg);
    }
    // 「应付金额超出上限」「额度不足 1 元」这类是参数问题，回 400 让用户改输入；
    // 其余（查汇率失败 / 写库失败）才是 500。
    if (/金额|额度|上限|超出|至少|必须/.test(msg)) {
      return badRequest(msg);
    }
    return jsonError(500, "创建订单失败", msg);
  }
}
