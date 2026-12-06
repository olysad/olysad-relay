/**
 * 爱发电开放 API（充值）。
 *
 * 凭据（创作者 user_id / API Token）从 relay_settings 读（见 lib/settings.ts 的
 * getAfdianSettings），**不读任何环境变量**——管理员在 /admin「收费管理」里配一次
 * 就生效，改凭据不用重新部署。
 *
 * V1 流程（没有 webhook，未认证创作者配不了）：
 *   用户下单 → 跳爱发电付款页（金额 + 归户码预填）
 *   → 用户回来点「我已支付」→ 服务端 query-order 查单 → 确认 status=2 后入账。
 *
 * 官方文档：https://guide.afdian.com/creator/developer.md
 * 关键事实（2026-12 实测）：
 *   - query-order 查不到订单返回 ec=200 + list: []，不是错误 → 调用方必须判 list.length；
 *   - 每页 50 条，page 从 1 起，按订单创建时间倒序；
 *   - 签名 = md5(token + "params" + paramsJson + "ts" + ts + "user_id" + userId)，
 *     ts 允许 3600s 延迟，签名只在服务端算。
 *
 * 依赖方向：afdian → settings（读配置）+ node:crypto / fetch；
 * 不 import 任何路由或 React 模块，纯函数部分可直接单测。
 */
import { createHash, randomInt } from "node:crypto";
import { getAfdianSettings } from "./settings";

/** 爱发电订单对象（query-order 返回的元素；webhook 的结构在不同层级） */
export interface AfdianOrder {
  out_trade_no: string;
  user_id: string;
  plan_id: string;
  /** 真实付款金额（人民币，字符串）；用兑换码抵扣时为 "0.00" */
  total_amount: string;
  /** 折扣前显示金额（人民币，字符串） */
  show_amount: string;
  /** 2 = 交易成功（文档：目前仅会推送此类型） */
  status: number;
  /** 订单留言；我们把它当归户码（REL-XXXXXXXX） */
  remark: string;
  custom_order_id?: string;
}

export interface AfdianOrderList {
  list: AfdianOrder[];
  total_count: number;
  total_page: number;
}

/** 爱发电站点根地址（付款页 + 开放 API 都在这） */
export const AFDIAN_BASE = "https://afdian.com";

/** 归户码 / relay 订单号：REL- 加 8 位大写字母数字（去掉 0/O/1/I 等易混字符） */
export const ORDER_NO_RE = /^REL-[A-HJ-NP-Z2-9]{8}$/;
const ORDER_NO_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 生成一个 relay 订单号（同时作为归户码取值）。随机源用 crypto，避免撞码。 */
export function makeOrderNo(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += ORDER_NO_ALPHABET[randomInt(ORDER_NO_ALPHABET.length)];
  return `REL-${s}`;
}

/**
 * 开放 API 签名。
 * 规则（官方原文）：sign = md5(token + "params" + <params 的 JSON 字符串> +
 * "ts" + <秒级 ts> + "user_id" + <user_id>)，各段直接拼接、无连接符。
 */
export function signRequest(token: string, paramsJson: string, ts: number, userId: string): string {
  return createHash("md5").update(`${token}params${paramsJson}ts${ts}user_id${userId}`).digest("hex");
}

/**
 * 拼爱发电付款页链接（自选金额）。
 * 文档实测：order/create 带 user_id 即进入自定义金额模式；
 * custom_price 是预填金额（可改）、remark 预填到「订单留言」。
 * 注意不是 plan_id，也不要带 custom_order_id（官方订单字段里没有它）。
 */
export function buildPayUrl(userId: string, amountCny: number, remark: string): string {
  const q = new URLSearchParams({
    user_id: userId,
    custom_price: amountCny.toFixed(2),
    remark,
  });
  return `${AFDIAN_BASE}/order/create?${q.toString()}`;
}

/**
 * 人民币金额按「1 美元 = rateUsdCny 元人民币」换算成美元额度。
 * 向下取整到 4 位小数：给用户的数量宁少勿多，避免浮点误差多送。
 * rate 非法（<=0 / 非有限数）时返回 0，由调用方当失败处理。
 */
export function cnyToUsd(amountCny: number, rateUsdCny: number): number {
  if (!Number.isFinite(amountCny) || amountCny <= 0) return 0;
  if (!Number.isFinite(rateUsdCny) || rateUsdCny <= 0) return 0;
  return Math.floor((amountCny / rateUsdCny) * 10000 + 1e-9) / 10000;
}

/* ---------------- 网络请求 ---------------- */

/** 开放 API 超时（毫秒）。爱发电偶尔慢，但不能把服务端请求一直吊着 */
const API_TIMEOUT_MS = 15_000;

/**
 * 开放 API 的响应信封。ec=200 才是成功；失败时 em 是给人看的原因。
 * 注意：**查不到订单也是 ec=200**（list 为空），所以 ec 不能当「有没有这笔单」用。
 */
interface AfdianEnvelope<T> {
  ec: number;
  em?: string;
  data?: T;
}

/**
 * 调一次爱发电开放 API：读配置 → 算签名 → POST → 校验 ec。
 * 查单和 ping 共用，签名/超时/错误话术只写一处，避免两边慢慢长歪。
 *
 * 签名用的 params 字符串必须和请求体里的**同一个变量**：官方规则是
 * md5(token + "params" + params + "ts" + ts + "user_id" + user_id)，
 * 服务端会拿请求体里的 params 原样重算，多一次 JSON.stringify 可能改键序/空格导致验签失败。
 */
async function postOpenApi<T>(
  path: string,
  params: Record<string, unknown>,
  /**
   * 可选的 params 后处理器：拿到已读取的配置，返回要真正发出去的 params。
   *
   * 2026-12-06 加。原因是 **ping 接口要求 params 里必须带 `user_id`**：
   * 传 `{}` 会被爱发电回 `ec:400003 "params was not valid json string"`
   * （`data.explain` 写着 "params must be json string"）。那句话**极具误导性**——
   * 看着像 JSON 序列化坏了，其实是「内容不合法，缺 user_id」。
   * 实测 `{"user_id": "..."}` 立刻回 `ec:200 "pong"`。
   *
   * 而 `user_id` 在 `postOpenApi` 内部才读得到（`getAfdianSettings()`），
   * 所以只能在这里回调给调用方补，而不是让调用方自己去读一遍配置拼参数。
   */
  buildParams?: (settings: { userId: string; token: string }) => Record<string, unknown>,
): Promise<AfdianEnvelope<T>> {
  const settings = await getAfdianSettings();
  if (!settings.userId || !settings.token) {
    // 错误信息里带 "afdian" 是给调用方做可识别判断用的（未配置 ≠ 查单失败）
    throw new Error("afdian 未配置：缺少创作者 user_id 或 API Token（管理员可在后台「收费管理」里补）");
  }
  const ts = Math.floor(Date.now() / 1000);
  const finalParams = buildParams
    ? buildParams({ userId: settings.userId, token: settings.token })
    : params;
  // ⚠️ 签名和请求体必须用**同一个**字符串（见函数头注释），所以只 stringify 一次
  const paramsJson = JSON.stringify(finalParams);
  const body = {
    user_id: settings.userId,
    params: paramsJson,
    ts,
    sign: signRequest(settings.token, paramsJson, ts, settings.userId),
  };

  let res: Response;
  try {
    res = await fetch(`${AFDIAN_BASE}/api/open/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      // 超时用 AbortSignal.timeout：到点真的断连接，不是「返回了再丢掉」
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    const err = e as Error;
    const msg =
      err.name === "TimeoutError" || err.name === "AbortError"
        ? `请求超时（${API_TIMEOUT_MS / 1000} 秒）`
        : err.message;
    throw new Error(`afdian 请求失败：${msg}`);
  }
  if (!res.ok) {
    // 平台出错时正文通常带原因，截一段进错误信息，排障不用再去翻日志
    const text = await res.text().catch(() => "");
    throw new Error(`afdian 返回 HTTP ${res.status}：${text.slice(0, 200)}`);
  }
  try {
    return (await res.json()) as AfdianEnvelope<T>;
  } catch (e) {
    throw new Error(`afdian 返回的不是合法 JSON：${(e as Error).message}`);
  }
}

/** 把接口里的数字字段（可能是字符串 / null）转成非负整数，不合法按 0 */
function countOf(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 调 query-order 查订单。
 * @param params page（从 1 起）/ outTradeNo（可逗号分隔多个）；不传默认 page=1
 * @throws 网络错误 / 签名错误 / 平台 ec != 200 时抛错（调用方决定降级）
 */
export async function queryOrders(params: { page?: number; outTradeNo?: string }): Promise<AfdianOrderList> {
  // out_trade_no 优先：知道平台单号时按单号精确查，比翻页找可靠
  const outTradeNo = params.outTradeNo?.trim();
  const bodyParams: Record<string, unknown> = outTradeNo
    ? { out_trade_no: outTradeNo }
    : { page: Number.isFinite(params.page) && (params.page as number) >= 1 ? Math.floor(params.page as number) : 1 };

  const env = await postOpenApi<{ list?: unknown; total_count?: unknown; total_page?: unknown }>(
    "query-order",
    bodyParams,
  );
  if (env.ec !== 200) {
    throw new Error(`afdian 查单失败（ec=${env.ec}）：${env.em || "未知错误"}`);
  }
  // 查不到订单是 ec=200 + list: []，不是错误——调用方必须自己判 list.length
  const data = env.data ?? {};
  const rawList = Array.isArray(data.list) ? data.list : [];
  const list = rawList.filter(
    (x): x is AfdianOrder => typeof x === "object" && x !== null,
  ) as AfdianOrder[];
  return {
    list,
    total_count: countOf(data.total_count),
    total_page: countOf(data.total_page),
  };
}

/**
 * 测试连接：用当前配置请求一次 /api/open/ping，
 * 返回 { ok, ec, em }。配置缺失时 ok=false，不抛。
 */
export async function pingAfdian(): Promise<{ ok: boolean; ec?: number; em?: string }> {
  try {
    /*
     * ⚠️ params 里**必须带 `user_id`**（2026-12-06 修）。
     *
     * 以前传的是 `{}`，爱发电回：
     *   {"ec":400003,"em":"params was not valid json string",
     *    "data":{"explain":"params must be json string"}}
     * 后台「测试连接」就显示这句话。但它不是在说序列化坏了，
     * 而是在说**内容里没有它要的字段**。实测补上 user_id 后立刻 `ec:200 em:"pong"`。
     *
     * 用户当时配的凭据本身是好的，签名也对——只有这一个按钮走错分支。
     */
    const env = await postOpenApi<unknown>("ping", {}, (settings) => ({
      user_id: settings.userId,
    }));
    if (env.ec === 200) return { ok: true, ec: env.ec };
    return { ok: false, ec: env.ec, em: env.em || "签名或凭据不正确" };
  } catch (e) {
    // 这个函数只给后台「测试连接」按钮用：失败要显示原因，不能把管理页打成 500
    return { ok: false, em: (e as Error).message };
  }
}

/** 汇率数据源（欧洲央行日牌价，免费无 key）；国内可直连，open.er-api.com 不行 */
const RATE_URL = "https://api.frankfurter.app/latest?from=USD&to=CNY";
const RATE_SOURCE = "frankfurter";
const RATE_TIMEOUT_MS = 8_000;

/**
 * 汇率内存缓存 5 分钟（按需求「可加模块级 5 分钟缓存，不写库」）。
 * 只缓存在**同一个实例**里：多实例各查各的，不影响正确性——入账用的是订单行的快照，
 * 不是这一刻的汇率。缓存只为了避免有人刷下单接口把数据源打挂。
 */
const RATE_TTL_MS = 5 * 60 * 1000;
let rateCache: { rate: number; at: number } | null = null;

/**
 * 实时汇率（1 USD = ? CNY）。
 * 数据源 API 无 key；结果由调用方决定缓存策略（下单时快照）。
 * 失败抛错，调用方降级（用最近一次成功值 / 拒绝下单）。
 */
export async function fetchUsdCnyRate(): Promise<{ rate: number; source: string }> {
  if (rateCache && Date.now() - rateCache.at < RATE_TTL_MS) {
    return { rate: rateCache.rate, source: RATE_SOURCE };
  }
  let res: Response;
  try {
    res = await fetch(RATE_URL, {
      signal: AbortSignal.timeout(RATE_TIMEOUT_MS),
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch (e) {
    const err = e as Error;
    const msg =
      err.name === "TimeoutError" || err.name === "AbortError"
        ? `请求超时（${RATE_TIMEOUT_MS / 1000} 秒）`
        : err.message;
    throw new Error(`查询汇率失败：${msg}`);
  }
  if (!res.ok) throw new Error(`查询汇率失败：数据源返回 HTTP ${res.status}`);

  let json: { rates?: { CNY?: unknown } };
  try {
    json = (await res.json()) as typeof json;
  } catch (e) {
    throw new Error(`查询汇率失败：数据源返回的不是合法 JSON（${(e as Error).message}）`);
  }
  // 方向很重要：接口问的是 from=USD&to=CNY，返回 rates.CNY = 1 美元能换多少人民币
  const rate = Number(json?.rates?.CNY);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("查询汇率失败：数据源没有返回合法的 USD→CNY 汇率");
  }
  rateCache = { rate, at: Date.now() };
  return { rate, source: RATE_SOURCE };
}
