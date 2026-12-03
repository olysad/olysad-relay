import { NextRequest } from "next/server";
import { fetchUsdCnyRate } from "@/lib/afdian";
import { badRequest, jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { getAfdianSettings, getServiceFeeTiersRaw } from "@/lib/settings";
import { calcQuote, MAX_AMOUNT, parseTiersFromStorage } from "@/lib/serviceFee";

export const dynamic = "force-dynamic";

/**
 * 充值报价：把「目标美元额度」换算成「服务费 + 应付人民币」。
 *
 *   GET /api/pay/afdian/quote?usd=10 → { usd_amount, fee_usd, fee_percent, total_usd, cny, rate }
 *
 * 为什么单独做一个报价接口、而不是让页面自己算：
 *   - 服务费阶梯是**管理员在后台配的**，前端拿不到（也不该拿到内部配置的解析逻辑）；
 *   - 汇率要实时查，前端算会多一次跨域请求，出错口径也不一致。
 * 页面在输入变化时 debounce 调这里，报价和真正下单（createOrder）走同一套
 * calcQuote，用户看到多少就付多少，不会出现「预览一个价、下单另一个价」。
 *
 * 只返回价格相关的数字，不含任何凭据 / 阶梯明细；限流按 user.id（见 ratelimit.ts 的键规则）。
 */

/** 报价 60 次/分钟：输入时 debounce 400ms，正常打字远用不到；防脚本拿它刷汇率源 */
const QUOTE_LIMIT = 60;
const QUOTE_WINDOW_MS = 60_000;

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const limit = hitRateLimit(`afdian:quote:${user.id}`, QUOTE_LIMIT, QUOTE_WINDOW_MS);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  // 只认正整数/小数的正数；空串、"abc"、负数、0 一律 400
  const raw = req.nextUrl.searchParams.get("usd");
  const usd = raw == null || raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(usd) || usd <= 0) {
    return badRequest("usd 必须是大于 0 的数字");
  }
  // 上界跟建单共用同一个常量（serviceFee.MAX_AMOUNT）：否则 1e308 会让 cny 溢出成 Infinity → JSON null，
  // 页面拿到 null 反而提示「应付不足 ¥1，请调高额度」，把人往错方向引。
  if (usd > MAX_AMOUNT) {
    return badRequest(`usd 不能超过 ${MAX_AMOUNT}`);
  }

  // 充值关掉 / 没配凭据时不报价：页面直接显示「暂不可用」，避免「看得到价、点支付才 403」
  try {
    const settings = await getAfdianSettings();
    if (!settings.enabled || !settings.userId || !settings.token) {
      return jsonError(403, "充值暂未开启", "管理员还没配好爱发电充值");
    }
  } catch (e) {
    return jsonError(500, "读取充值配置失败", (e as Error).message);
  }

  try {
    const { rate } = await fetchUsdCnyRate();
    // fetchUsdCnyRate 正常不会给非法值，这里再兜一层：报价接口不能把 rate=0 算进应付金额
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error("汇率非法");
    }
    // 阶梯表从 relay_settings 读；解析失败已在 parseTiersFromStorage 里回落默认值
    const storage = await getServiceFeeTiersRaw();
    const { tiers } = parseTiersFromStorage(storage);
    const quote = calcQuote(usd, rate, tiers);

    return Response.json({
      usd_amount: quote.usd,
      fee_usd: quote.fee,
      fee_percent: quote.fee_percent,
      total_usd: quote.total_usd,
      cny: quote.cny,
      rate,
    });
  } catch (e) {
    // 汇率源挂了 / 超时：给一句用户能看懂的话，detail 留给排错
    return jsonError(500, "汇率查询失败，稍后再试", (e as Error).message);
  }
}
