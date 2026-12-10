/**
 * Waffo Pancake 充值订单：下单（建会话锁价）/ 读订单 / 建会话失败时保留订单。
 *
 * ## 这条链路是什么（方案见 docs/future/WAFFO.md，契约见 docs/future/W2-CONTRACT.md）
 *
 *   用户输入目标美元本金
 *     → `calcQuote()` 算服务费与应付人民币（**唯一取整路径**）
 *     → 落一张 pending 订单（金额、汇率全部快照）
 *     → 拿订单号建收银台会话（`priceSnapshot` 锁死金额，用户改不了）
 *     → 回填 sessionId / checkoutUrl / 过期时间
 *     → 前端 `window.location.href` 跳过去付款
 *     → **Webhook 到账**（不在本文件，由入账那一侧负责）
 *
 * 和爱发电那条线（`orderStore.ts`）的根本区别：**没有「我已支付」按钮**。
 * 归户靠 `orderMerchantExternalId`（= 本地单号）原样带回，不靠用户填留言；
 * 也没有 `proRateUsd` 折算——金额被锁死，`credited_usd` 恒等于 `usd_amount`。
 *
 * ## 为什么先落库再建会话（顺序不能反）
 *
 * 订单号必须**先**存在于本地、再发给 Waffo：Webhook 可能比我们的响应更快到
 * （极端情况下建会话成功后立刻付款），那时入账要能按 `order_no` 找到这一行。
 * 反过来的顺序会有一段时间「平台侧已经有这笔单、本地还没有」，那就只能靠补账猜。
 *
 * 建会话失败时订单**保留 pending**，不删不标 cancelled：用户可以在订单页重试
 * （重试是「给同一行补建会话」，不会多出一张单）。见 `ensureCheckoutSession`。
 *
 * ## 依赖方向
 *
 * waffoOrders → waffoApi / waffoCredentials / serviceFee / afdian（汇率）/ supabase / config，
 * 单向；不 import 路由或 React。算钱的函数在 `serviceFee.ts`，签名在 `waffoApi.ts`，
 * 本文件只做「编排 + 落库」。
 */

import { randomInt } from "node:crypto";
import { fetchUsdCnyRate } from "./afdian";
import { adminClient } from "./supabase";
import { calcQuote, MAX_AMOUNT, parseTiersFromStorage } from "./serviceFee";
import { getServiceFeeTiersRaw } from "./settings";
import { creditOrderByNo } from "./waffoCredit";
import {
  WAFFO_API_BASE,
  WAFFO_CHECKOUT_PATH,
  buildAuthHeaders,
  buildCheckoutBody,
  parseCheckoutSession,
  signRequest,
  type CheckoutSession,
} from "./waffoApi";
import {
  getWaffoApiKey,
  getWaffoChannelConfig,
  type WaffoChannelMode,
  type WaffoEnv,
} from "./waffoCredentials";

/** 单笔充值下限（美元）。和爱发电同一口径（`/api/pay/afdian/orders` 的 USD_MIN） */
export const WAFFO_USD_MIN = 1;
/** 单笔充值上限（美元）。直接复用 serviceFee 的上限，两处不能各写一个数 */
export const WAFFO_USD_MAX = MAX_AMOUNT;

/* ---------------- 单号 ---------------- */

/**
 * 本地单号前缀。**和爱发电的 `REL-` 分开**：
 *
 * 两种渠道的订单可能同时存在，而单号会原样出现在 Waffo 收银台、Webhook、
 * 用户看到的订单页上。前缀不同，排障时一眼就知道该翻哪张表
 * （`REL-` → `relay_afdian_orders`，`WAF-` → `relay_pay_orders`）。
 */
export const WAFFO_ORDER_PREFIX = "WAF-";

/** 单号字符集：去掉容易看混的 0/O/1/I，和爱发电那边一致（用户可能要照抄） */
const ORDER_NO_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 单号正文长度 */
const ORDER_NO_BODY_LEN = 16;

/**
 * 单号格式。**必须和 `makeWaffoOrderNo()` 的输出对得上**，
 * 入账那一侧要用它校验「Webhook 带回的 orderMerchantExternalId 是不是我们发的」。
 */
export const WAFFO_ORDER_NO_RE = /^WAF-[A-HJ-NP-Z2-9]{16}$/;

/**
 * 生成一个本地单号：`WAF-` + 16 位大写字母数字。
 *
 * 为什么 16 位而不是 8 位（爱发电那边是 8 位）：这里的单号会进 `priceSnapshot`
 * 订单的 `orderMerchantExternalId`，撞了就归错户，而 31^8 ≈ 8.5e11 在「每秒几单、
 * 跑几年」的量级下生日碰撞已经不能忽略；31^16 ≈ 4.5e23，可以当作不会撞。
 * 数据库上的 `order_no unique` 仍然是最后一道闸（真撞了 insert 会报错，不会静默）。
 *
 * 随机源用 `node:crypto` 的 `randomInt`，不用 `Math.random()`。
 */
export function makeWaffoOrderNo(): string {
  let s = "";
  for (let i = 0; i < ORDER_NO_BODY_LEN; i++) s += ORDER_NO_ALPHABET[randomInt(ORDER_NO_ALPHABET.length)];
  return `${WAFFO_ORDER_PREFIX}${s}`;
}

/* ---------------- 金额与入参 ---------------- */

/**
 * 解析并校验用户输入的目标本金（美元）。
 *
 * 类型上只认 number / 非空数字字符串：`Number(true)` 会变 1、`Number([])` 会变 0，
 * 直接 `Number()` 会把「传错类型」悄悄当成合法额度。非法值抛错（中文，可回 400）。
 *
 * **不在这里取整**：本金的取整属于 `calcQuote()` 的职责（它返回 `round4` 过的 `usd`），
 * 这里只拦明显不合法的输入。
 */
export function parseUsdAmount(raw: unknown): number {
  const usd =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(usd) || usd < WAFFO_USD_MIN || usd > WAFFO_USD_MAX) {
    throw new Error(`充值额度必须在 ${WAFFO_USD_MIN}–${WAFFO_USD_MAX} 美元之间`);
  }
  return usd;
}

/** 一次报价的全部快照字段（**全部来自 calcQuote + fetchUsdCnyRate**，不在这里算钱） */
export interface WaffoQuote {
  usd: number;
  fee: number;
  cny: number;
  rate: number;
  rateSource: string;
  rateAt: string;
}

/**
 * 取一次下单报价：读阶梯 → 查汇率 → `calcQuote()`。
 *
 * 汇率失败**向上抛**（不降级用上次的值）：应付人民币会写进订单快照、
 * 再由 `priceSnapshot` 锁死，拿一个说不清来路的汇率报出去是错的。
 */
export async function quoteForWaffo(usdAmount: number): Promise<WaffoQuote> {
  const usd = parseUsdAmount(usdAmount);
  const { tiers } = parseTiersFromStorage(await getServiceFeeTiersRaw());
  const { rate, source } = await fetchUsdCnyRate();
  const quote = calcQuote(usd, rate, tiers);
  if (!(quote.cny > 0)) {
    throw new Error("应付金额算不出来（汇率或服务费阶梯异常），请稍后再试");
  }
  return {
    usd: quote.usd,
    fee: quote.fee,
    cny: quote.cny,
    rate,
    rateSource: source,
    rateAt: new Date().toISOString(),
  };
}

/* ---------------- 落库 ---------------- */

/**
 * Waffo 订单状态的对外取值域。**四值**，和库里的 check 约束一一对应。
 *
 *   `pending`    —— 已下单、还没付款（唯一能建 / 重开收银台的状态）
 *   `credited`   —— 已入账，额度已加
 *   `cancelled`  —— 用户取消 / 收银台会话作废 / 过期**并入其中**（旧 `expired` 已废）
 *   `unexpected` —— 异常，**要人工看**（旧 `ignored` 改名而来；不是「忽略」而是「对不上」）
 *
 * `cancelled` 与 `unexpected` 的区别是**要不要人动手**：
 * cancelled 是正常终态，且**仍可被后来到达的付款事件自愈成 credited**（见 `cancelWaffoOrder`）；
 * unexpected 是「这张单和平台侧对不上、代码判不了」，补查也不会好。
 */
export type WaffoOrderStatus = "pending" | "credited" | "cancelled" | "unexpected";

/** 对外暴露的订单形状（camelCase，numeric 一律 Number() 收口） */
export interface WaffoOrderView {
  id: number;
  orderNo: string;
  usdAmount: number | null;
  feeUsd: number | null;
  amountCny: number;
  rateUsdCny: number | null;
  status: WaffoOrderStatus;
  environment: WaffoEnv;
  /** 收银台地址；还没建会话 / 建会话失败时为 null */
  checkoutUrl: string | null;
  sessionId: string | null;
  sessionExpiresAt: string | null;
  paidAmountCny: number | null;
  creditedUsd: number | null;
  createdAt: string;
  paidAt: string | null;
  creditedAt: string | null;
}

/** `relay_pay_orders` 的一行（PostgREST 里 numeric 可能以字符串返回） */
interface WaffoOrderRow {
  id: number;
  order_no: string;
  user_id: number | string;
  usd_amount: number | string | null;
  fee_usd: number | string | null;
  amount_cny: number | string;
  rate_usd_cny: number | string | null;
  environment: string;
  status: string;
  checkout_url: string | null;
  session_id: string | null;
  session_expires_at: string | null;
  paid_amount_cny: number | string | null;
  credited_usd: number | string | null;
  created_at: string;
  paid_at: string | null;
  credited_at: string | null;
}

const KNOWN_STATUS = new Set<WaffoOrderStatus>([
  "pending",
  "credited",
  "cancelled",
  "unexpected",
]);

function toNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 库里一行 → 对外视图。未知状态按 pending（还能再操作），环境未知按 test（失败安全侧）。
 *
 * 库里的 check 约束已经只允许四值，这里的兜底是**防御性**的：手工改过的行、
 * 将来加值但先上了库没上代码、或者读到的行比代码新。落到 `pending` 的后果是
 * 「看起来还能操作」，比落到 `credited`（假装钱到账）安全；真有人点「去支付」
 * 也只是重新建一个收银台。
 *
 * 注意它**不是**为旧 `expired` 行准备的：那个状态已经并入 `cancelled`，
 * 迁移 `20261222_order_status_collapse.sql` 会把存量行改写成 `cancelled`，
 * 生产库实测零行受影响。别拿「兼容旧 expired」当写兜底的理由。
 */
export function toWaffoOrderView(row: WaffoOrderRow): WaffoOrderView {
  const status = KNOWN_STATUS.has(row.status as WaffoOrderStatus)
    ? (row.status as WaffoOrderStatus)
    : "pending";
  return {
    id: Number(row.id),
    orderNo: row.order_no,
    usdAmount: toNumber(row.usd_amount),
    feeUsd: toNumber(row.fee_usd),
    amountCny: Number(row.amount_cny),
    rateUsdCny: toNumber(row.rate_usd_cny),
    status,
    environment: row.environment === "prod" ? "prod" : "test",
    checkoutUrl: row.checkout_url,
    sessionId: row.session_id,
    sessionExpiresAt: row.session_expires_at,
    paidAmountCny: toNumber(row.paid_amount_cny),
    creditedUsd: toNumber(row.credited_usd),
    createdAt: row.created_at,
    paidAt: row.paid_at,
    creditedAt: row.credited_at,
  };
}

/** PostgREST 唯一约束冲突（23505）：`order_no` 撞了 */
function isUniqueViolation(e: unknown): boolean {
  const rec = e as { code?: string; message?: string } | null;
  return rec?.code === "23505" || /duplicate key|unique constraint/i.test(rec?.message ?? "");
}

/**
 * 建一张 pending 订单（**不调 Waffo**）。
 *
 * 单号撞库时重试几次（唯一约束是最后一道闸）。重试次数刻意小：
 * 真撞上说明随机源出了问题（比如进程里 crypto 被劫持），继续重试只是拖时间。
 */
async function insertPendingOrder(
  userId: number,
  quote: WaffoQuote,
  environment: WaffoEnv,
  productId: string,
): Promise<WaffoOrderRow> {
  const MAX_ATTEMPTS = 3;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const orderNo = makeWaffoOrderNo();
    const { data, error } = await adminClient()
      .from("relay_pay_orders")
      .insert({
        channel: "waffo",
        user_id: userId,
        order_no: orderNo,
        // 三件套全部来自 calcQuote（见 quoteForWaffo），这里不做任何运算
        usd_amount: quote.usd,
        fee_usd: quote.fee,
        amount_cny: quote.cny,
        rate_usd_cny: quote.rate,
        rate_source: quote.rateSource,
        rate_at: quote.rateAt,
        waffo_product_id: productId,
        environment,
        status: "pending",
      })
      .select("*")
      .single();
    if (!error) return data as WaffoOrderRow;
    if (!isUniqueViolation(error)) throw new Error(`创建订单失败：${error.message}`);
    lastError = error;
    console.error(`[waffo] 单号撞库（第 ${attempt} 次），换一个重试`);
  }
  throw new Error(`创建订单失败：连续 ${MAX_ATTEMPTS} 次单号冲突，${(lastError as Error)?.message ?? ""}`);
}

/** 回填建会话结果。`expiresAt` 为 null 时也写 null（回包没给就如实留空） */
async function saveSession(row: WaffoOrderRow, session: CheckoutSession): Promise<WaffoOrderRow> {
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .update({
      session_id: session.sessionId,
      checkout_url: session.checkoutUrl,
      session_expires_at: session.expiresAt,
      updated_at: new Date().toISOString(),
    })
    .eq("id", Number(row.id))
    .eq("status", "pending")
    .select("*");
  if (error) throw new Error(`回填收银台会话失败：${error.message}`);
  const rows = (data ?? []) as WaffoOrderRow[];
  if (rows.length === 0) {
    // CAS 没抢到：期间被入账 / 取消（极端情况）。重读给真实状态，别把回填失败说成失败
    const fresh = await fetchOrderRow(Number(row.user_id), Number(row.id));
    return fresh;
  }
  return rows[0]!;
}

/**
 * 读一行并校验归属。用 id + user_id 两个条件：越权查别人的单直接「不存在」，
 * 不泄露金额、单号、会话地址。
 */
async function fetchOrderRow(userId: number, orderId: number): Promise<WaffoOrderRow> {
  if (!Number.isFinite(orderId) || orderId <= 0) throw new Error("订单 ID 不合法");
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .select("*")
    .eq("id", orderId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`读取订单失败：${error.message}`);
  if (!data) throw new Error("订单不存在或不属于当前用户");
  return data as WaffoOrderRow;
}

/* ---------------- 建会话（出站 API） ---------------- */

/** 出站 API 超时。建会话要落平台侧数据，不能把请求一直吊着 */
const API_TIMEOUT_MS = 15_000;

/**
 * 调 Waffo 建收银台会话。
 *
 * ⚠️ **签名和 body 必须用同一个字符串**：`bodyStr` 只 stringify 一次，
 * 既拿去算 `base64(sha256(bodyStr))`、又当 fetch 的 body。分两次 stringify
 * 是对端 401 的经典来源（和入站验签「必须用原始字节」是同一个坑）。
 *
 * 时间戳只取一次（秒）：同一个值进 `X-Timestamp` 头和签名原文。
 *
 * 失败一律抛 `Error`，消息里带 HTTP 状态和**截断后的**响应正文（不含任何密钥）。
 */
export async function createCheckoutSession(input: {
  merchantId: string;
  privateKey: string;
  body: unknown;
}): Promise<CheckoutSession> {
  // 只 stringify 一次（见函数头注释）
  const bodyStr = JSON.stringify(input.body);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signRequest({
    method: "POST",
    path: WAFFO_CHECKOUT_PATH,
    timestamp,
    bodyStr,
    privateKeyPem: input.privateKey,
  });

  let res: Response;
  try {
    res = await fetch(`${WAFFO_API_BASE}${WAFFO_CHECKOUT_PATH}`, {
      method: "POST",
      headers: {
        ...buildAuthHeaders({ merchantId: input.merchantId, timestamp, signature }),
        "Content-Type": "application/json",
        // 官方要求带客户端标识；不带也不报错，但排障时对方后台能看出请求来源
        "User-Agent": "olysad-relay/1.0",
      },
      body: bodyStr,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    const err = e as Error;
    const msg =
      err.name === "TimeoutError" || err.name === "AbortError"
        ? `请求超时（${API_TIMEOUT_MS / 1000} 秒）`
        : err.message;
    throw new Error(`Waffo 建会话请求失败：${msg}`);
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    // 正文截断进错误信息：官方 400 的正文里直接写着「哪个字段不对」，是排障最快的一条路
    throw new Error(`Waffo 建会话返回 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (e) {
    throw new Error(`Waffo 建会话回包不是合法 JSON：${(e as Error).message}`);
  }
  return parseCheckoutSession(payload);
}

/**
 * 给一行 pending 订单补建会话（下单失败后的重试也走这里）。
 *
 * 已经有 `checkout_url` 就直接返回，不再建——**同一个订单号重复建会话会在平台侧
 * 留下多个收银台会话**，而它们指向同一笔本地订单，钱到账时归户没问题，
 * 但用户点了两次会看到两个不同的页面，排障时也会多出若干「僵尸会话」。
 * 会话过期（`session_expires_at` 已过）则视为不可复用，重新建。
 */
async function ensureSessionFor(
  row: WaffoOrderRow,
  merchantId: string,
  privateKey: string,
  productId: string,
): Promise<WaffoOrderRow> {
  const reusable =
    row.status === "pending" &&
    Boolean(row.checkout_url) &&
    (row.session_expires_at == null || Date.parse(row.session_expires_at) > Date.now());
  if (reusable) return row;

  const body = buildCheckoutBody({
    productId,
    // 金额快照来自订单行，**不是**重新算一遍：用户在收银台看到的价必须等于订单上的价
    amountCny: Number(row.amount_cny),
    orderNo: row.order_no,
  });
  const session = await createCheckoutSession({ merchantId, privateKey, body });
  return saveSession(row, session);
}

/* ---------------- 对外：下单 ---------------- */

/**
 * 下单：建 pending 订单 → 建收银台会话 → 回填 → 返回。
 *
 * 失败语义（**都不要吞**）：
 *   - 渠道没开 / 凭据没配齐 → 抛带「waffo」字样的错，路由映射成 403（和爱发电同款约定）；
 *   - 参数不合法（额度越界）→ 中文错，路由回 400；
 *   - **Waffo 调用失败 → 订单保留 pending，抛出带原因的错误**，路由回 502。
 *     订单不删不标 cancelled：用户可以在订单页对同一行重试（`retryCheckout`），
 *     这样不会因为一次平台抖动多出一堆废弃订单。
 */
export async function createWaffoOrder(
  userId: number,
  rawUsd: unknown,
): Promise<{ order: WaffoOrderView; checkoutUrl: string }> {
  // 先校验输入再读配置：额度明显不对时不用读库、不用查汇率
  const usd = parseUsdAmount(rawUsd);

  const cfg = await getWaffoChannelConfig();
  assertChannelUsable(cfg.mode, cfg.missing);

  // 私钥只在真正要签名时读一次（不进 cfg，详见 waffoCredentials.ts）
  const privateKey = await getWaffoApiKey(cfg.env);
  if (!privateKey) throw new Error(`waffo 未配置：缺少 waffo_api_key_${cfg.env}`);

  const quote = await quoteForWaffo(usd);
  const row = await insertPendingOrder(userId, quote, cfg.env, cfg.productId!);

  try {
    const filled = await ensureSessionFor(row, cfg.merchantId!, privateKey, cfg.productId!);
    const view = toWaffoOrderView(filled);
    if (!view.checkoutUrl) {
      // 走到这里说明回填时被并发改掉了状态（CAS 没抢到），没有收银台地址可给
      throw new Error(`订单 ${view.orderNo} 当前状态是 ${view.status}，无法创建收银台`);
    }
    return { order: view, checkoutUrl: view.checkoutUrl };
  } catch (e) {
    console.error(`[waffo] 订单 ${row.order_no} 建会话失败（订单保留 pending）：${(e as Error).message}`);
    throw new Error(`创建收银台失败（订单 ${row.order_no} 已保留，可稍后重试）：${(e as Error).message}`);
  }
}

/**
 * 对一张已存在、仍 pending 的订单重试建会话。
 *
 * 为什么需要它：建会话失败的那张单**故意留着 pending**（见 createWaffoOrder 的失败语义），
 * 用户回来点「去支付」时不该被逼着再下一单——那样会多出一条永远付不掉的订单。
 * 重试是幂等的：`ensureSessionFor` 会复用未过期的会话。
 */
export async function retryWaffoCheckout(
  userId: number,
  orderId: number,
): Promise<{ order: WaffoOrderView; checkoutUrl: string }> {
  const row = await fetchOrderRow(userId, orderId);
  if (row.status !== "pending") {
    // 已入账 / 已取消 / 异常：没有「再建一个收银台」的意义
    throw new Error(`订单 ${row.order_no} 当前状态是 ${row.status}，不能再去支付`);
  }

  /*
   * 环境对不上就别拿旧单去付：订单结算在哪个环境由**建会话时那把钥匙**决定，
   * 用另一个环境的钥匙重新建会话，平台侧会把这笔记到另一个环境，
   * 而本地这一行的 `environment` 改不了 —— 入账时 environment 严格相等那条会把它判成
   * env_mismatch，钱就卡住了。让用户重新下单比留一笔对不上的单好。
   *
   * 比的是 `cfg.env`（test/prod）和 `row.environment`（test/prod）：
   * **不能**拿 `cfg.mode`（afdian/waffo/both）来比，那是另一个维度，比较会恒真。
   */
  const cfg = await getWaffoChannelConfig();
  assertChannelUsable(cfg.mode, cfg.missing);
  if (cfg.env !== row.environment) {
    throw new Error(
      `订单 ${row.order_no} 属于 ${row.environment} 环境，当前用的却是 ${cfg.env}，请重新下单`,
    );
  }

  const privateKey = await getWaffoApiKey(cfg.env);
  if (!privateKey) throw new Error(`waffo 未配置：缺少 waffo_api_key_${cfg.env}`);

  const productId = cfg.productId!;
  try {
    const filled = await ensureSessionFor(row, cfg.merchantId!, privateKey, productId);
    const view = toWaffoOrderView(filled);
    if (!view.checkoutUrl) throw new Error(`订单 ${view.orderNo} 没有可用的收银台地址`);
    return { order: view, checkoutUrl: view.checkoutUrl };
  } catch (e) {
    console.error(`[waffo] 订单 ${row.order_no} 补建会话失败：${(e as Error).message}`);
    throw new Error(`创建收银台失败（订单 ${row.order_no} 仍为待支付）：${(e as Error).message}`);
  }
}

/**
 * Waffo 这条充值线能不能对外下单。
 *
 * 两个条件**分开判**，因为它们是两件不同的事（2026-12-10 契约修正就是踩在这个混同上）：
 *
 *   1. `mode === "afdian"` → 渠道开关没把 Waffo 放出来。注意这里判的是 `afdian`，
 *      **不是**旧契约那个已经被删掉的 `off`；`waffo` / `both` 都放行。
 *   2. 凭据没配齐 → 环境里缺商品 / 私钥（`missing` 由 `getWaffoChannelConfig` 按
 *      **当前环境**算好，键名进日志给管理员看）。
 *
 * 两件事用**同一条**错误话术（都带 `waffo` 字样），路由据此回 403：
 * 对用户来说修法一样——找管理员，页面显示「充值未开启」比「缺 key」合适。
 * 具体缺哪些键只进服务端日志（**日志里只有键名，没有值**）。
 */
function assertChannelUsable(mode: WaffoChannelMode, missing: string[]): void {
  if (mode === "afdian") {
    throw new Error("waffo 充值入口未开启（管理员在后台的渠道开关里关掉了）");
  }
  if (missing.length) {
    console.error(`[waffo] 渠道 ${mode} 未配齐，缺少：${missing.join(" / ")}`);
    throw new Error(`waffo 未配置：缺少 ${missing.join(" / ")}（管理员可在后台「收费管理」里补）`);
  }
}

/**
 * 按**本地单号**查一行，带归属校验。找不到 / 不属于该账号一律返回 null（调用方回 404）。
 *
 * 为什么按单号查而不是按 id：`/pay/success` 页面拿到的东西只有 URL 里的
 * `order_no`（那是我们塞进 create-session 的归户键，收银台原样带回来），
 * 它手里没有自增 id。
 *
 * **越权的防线是 `user_id` 条件**，不是「单号猜不到」：单号是随机 16 位，
 * 但把权限建在「猜不到」上迟早出事。所以这里 `eq("id")` 换成 `eq("order_no")` 之后
 * 仍然带着 `eq("user_id", userId)`，查别人的单就是 `null`。
 */
export async function getWaffoOrderByNo(userId: number, orderNo: string): Promise<WaffoOrderView | null> {
  const no = (orderNo ?? "").trim();
  if (!no) return null;
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .select("*")
    .eq("order_no", no)
    .eq("user_id", userId)
    .eq("channel", "waffo")
    .maybeSingle();
  if (error) throw new Error(`读取订单失败：${error.message}`);
  return data ? toWaffoOrderView(data as WaffoOrderRow) : null;
}

/**
 * 某账号的 Waffo 订单列表（按创建时间倒序）。`limit` 给订单页用。
 *
 * **不顺手改过期状态**：爱发电那边读列表会把超 24h 的 pending 标 expired（它没有 Webhook，
 * 过期只能靠它自己判）。这里入账由 Webhook 驱动，而 Webhook 可能比我们想的晚到
 * （重试窗口 33 分钟），读列表就改状态会让「其实已经付了」的单看起来过期。
 * 展示层看 `sessionExpiresAt` 判断收银台还能不能开。
 * （重点：**Waffo 这边本来就没有 `expired` 这个状态**，逾期只体现在 `sessionExpiresAt`；
 * 2026-12-10 起全项目废除了 `expired`，语义并入 `cancelled`。）
 */
export async function listWaffoOrders(
  userId: number,
  limit = 20,
): Promise<WaffoOrderView[]> {
  const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .select("*")
    .eq("user_id", userId)
    .eq("channel", "waffo")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(n);
  if (error) throw new Error(`读取订单列表失败：${error.message}`);
  return ((data ?? []) as WaffoOrderRow[]).map(toWaffoOrderView);
}

/* ================================================================== */
/* 取消 / 删除（与爱发电那套规则对齐）                                 */
/* ================================================================== */

/**
 * ⚠️ **Waffo 的取消和爱发电有一个根本差别，必须先说清。**
 *
 * 爱发电取消是「去平台查单 → 确认没付款 → 本地标 cancelled」。
 * **Waffo 没有查单这个动作**（入账全靠 Webhook 推送），所以这里只能：
 *
 *   1. **先看有没有入账事件**（等价于「查单」：有 `order.completed` 事件
 *      说明用户其实付了款，哪怕本地还是 pending）；
 *   2. 有 → 先跑补入账，入账成功这张单就**不能**取消；
 *   3. 没有 → CAS 标 `cancelled`。
 *
 * ## 那个消不掉的窗口
 *
 * 「第 1 步没查到事件 → 用户恰好在这期间付了款 → 本地标 cancelled」
 * 这个窗口和爱发电那边一模一样，兜底也一样：**事务函数的 CAS 条件包含 `cancelled`**，
 * 所以 Webhook 后来到达时仍能把订单从 `cancelled` 改成 `credited`（竞态自愈）。
 * `payOrders.canRecheck()` 也把 `cancelled` 算作可补查，用户能手动救。
 *
 * ⚠️ **这个兜底依赖 `waffoCredit.ts` 的应用层判定也放行 `cancelled`**（2026-12-10 修掉的
 * 那个 bug 就是它没放行）。数据库的 CAS 允许归允许，应用层在调到 RPC 之前就先判成
 * anomaly 转人工的话，自愈根本走不到 —— 两处判定必须同时对上，改一处必改另一处。
 *
 * ## 唯一没做到的事
 *
 * **收银台会话不会被关掉**：我们没有 Waffo 的「取消会话」接口（`waffoApi.ts` 里没有，
 * 官方文档也没记录）。所以用户手里那个收银台链接在过期前**仍然能付款**。
 * 这是能力边界，不是 bug——真要关，得先确认 Waffo 有没有对应 API；
 * 而在关掉之前，上面那个「取消单仍能付款」的窗口就是常态，不是例外。
 *
 * 返回语义与爱发电 `cancelOrder` 对齐：`cancelled` / `credited` / `not_available`。
 */
export async function cancelWaffoOrder(
  userId: number,
  orderNo: string,
): Promise<{ order: WaffoOrderView | null; result: "cancelled" | "credited" | "not_available" }> {
  const no = (orderNo ?? "").trim();
  if (!no) throw new Error("订单号不能为空");

  const row = await fetchOrderRowByNo(userId, no);
  if (!row) throw new Error("订单不存在");

  /*
   * 只有 pending 能取消。
   * credited 回 credited（已经是到账单，不能再取消）；cancelled / unexpected 回 not_available。
   *
   * 这里**不再带 `expired`**：该状态已废除并入 cancelled，表里不会再有它的行，
   * 留着只会让人以为还有一个「过期单可取消」的分支（而且撞约束会直接报错）。
   */
  if (row.status !== "pending") {
    return {
      order: toWaffoOrderView(row),
      result: row.status === "credited" ? "credited" : "not_available",
    };
  }

  /*
   * 「查单」的等价物：看有没有入账事件。
   * 有就说明钱其实已经付了，先补入账；补成功即不可取消。
   */
  const outcome = await creditOrderByNo(no);
  if (outcome === "credited" || outcome === "already") {
    const fresh = await fetchOrderRowByNo(userId, no);
    return {
      order: fresh ? toWaffoOrderView(fresh) : null,
      result: "credited",
    };
  }

  // 没查到付款事件：CAS 标 cancelled（只从 pending 抢）
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("user_id", userId)
    .in("status", ["pending"])
    .select("*");
  if (error) throw new Error(`取消订单失败：${error.message}`);

  const updated = (data ?? []) as WaffoOrderRow[];
  if (updated.length === 1) {
    return { order: toWaffoOrderView(updated[0]!), result: "cancelled" };
  }

  // CAS 没抢到：并发操作改了状态，重读给真实结果
  const fresh = await fetchOrderRowByNo(userId, no);
  if (!fresh) throw new Error("订单不存在");
  return {
    order: toWaffoOrderView(fresh),
    result: fresh.status === "credited" ? "credited" : "not_available",
  };
}

/** 按单号取一行原始订单（归属校验靠 user_id 条件） */
async function fetchOrderRowByNo(userId: number, orderNo: string): Promise<WaffoOrderRow | null> {
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .select("*")
    .eq("order_no", orderNo)
    .eq("user_id", userId)
    .eq("channel", "waffo")
    .maybeSingle();
  if (error) throw new Error(`读取订单失败：${error.message}`);
  return (data as WaffoOrderRow | null) ?? null;
}
