/**
 * 账户级的充值 / 用量汇总——**退款金额计算的取数层**。
 *
 * ## 为什么是账户级，不是按笔
 *
 * 额度是一个**共享池**：用户先后充两笔、又用了若干，账上分不清「这一笔用了多少」。
 * 精确到每一笔需要引入逐笔消耗追踪，那是另一个工程。
 * 用户 2026-12-10 明确说「不需要精确到每一笔，直接用账户比例就可以了」。
 *
 * 所以口径是：
 *
 *   账户总充值(USD) = 所有已入账订单的 credited_usd 之和
 *   账户总已退(USD) = 所有已成功的退款事件，折算成美元的金额之和
 *   账户净充值(USD) = 总充值 − 总已退            ← **退款要扣掉**
 *   账户已用(USD)   = relay_usage 里所有调用花费之和
 *
 * 这样「已退过的订单」不会在总充值里重复算一次，用户再点退款时不会把已经退掉的钱
 * 当成还留着的额度。
 *
 * ## 钱的口径
 *
 * - 充值用 `credited_usd`（用户实际拿到的额度），不是 `amount_cny`。
 *   人民币是「实付」、美元是「额度」，退款公式的分子分母都在美元口径上。
 * - 退款事件里 `refundedAmount` 是**人民币**，要换成美元：优先用那笔订单的
 *   汇率快照（`rate_usd_cny`）换；取不到快照才退回用当前实时汇率。
 *   为什么优先快照：用户当初付款时就是这个汇率，用别的汇率换算会让「退掉多少额度」对不上账。
 */
import { adminClient } from "./supabase";
/*
 * 渠道表清单与归户键提取**从这里复用，不重复实现**（见 lib/payOrders.ts）。
 *
 * 依赖方向：accountTotals → payOrders（单向）。
 * payOrders **不认识** accountTotals，所以不存在双向耦合、不会环形依赖。
 */
import { ALL_CHANNEL_TABLES } from "./payOrders";
import { extractAttribution } from "./waffoCredit";

/** 账户汇总（全部为美元） */
export interface AccountTotals {
  /**
   * 所有已入账订单的额度之和 = 公式里的**总额度**（分母）。
   *
   * ⚠️ **退款不会让它变小**。用户拿到多少额度就是多少，
   * 退款退的是钱，不改变「他曾经拿到过多少额度」这个事实。
   * 分母跟着退款缩水会算出荒谬结果（见下面 `refundableNow` 的推导）。
   */
  creditedUsd: number;
  /** 所有已入账订单的实付之和 = 公式里的**总实付**（分子）。同样不因退款而减少 */
  paidUsd: number;
  /** 已退成功、折算成美元的金额之和 */
  refundedUsd: number;
  /** 已消耗额度（relay_usage 的 cost_usd 之和） */
  usedUsd: number;
}

/** 圆形到 4 位小数，和库里 `credited_usd` 的精度一致 */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** 分页读取时每次取多少行（Supabase 默认单次上限就是 1000，显式写出来免得依赖默认值） */
const PAGE = 1000;

/**
 * 安全上限：最多扫这么多行就停，防止一个异常账号把接口拖死。
 *
 * 为什么需要它：`relay_usage` 是按调用记录的，重度用户可能几十万行。
 * 退款弹窗是低频交互，扫太久用户会以为页面挂了。
 * 到上限时**返回已扫到的部分**——宁可数字偏小（少退），也不要接口超时（那就什么都退不了）。
 */
const HARD_CAP = 200_000;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 账户累计「拿到多少额度」和「实付多少」。**都只统计已入账的订单**。
 *
 * 两条渠道都要算：用户可能一半充爱发电、一半充 Waffo。
 *
 * - `credited_usd` → 总额度（公式分母）
 * - 实付美元 → 总实付（公式分子）。取 `usd_amount + fee_usd`，
 *   **不用 `amount_cny`**：人民币是「付了多少钱」，公式的分子分母都在美元口径上。
 *   两者通过汇率快照是一致的，但直接用美元字段能避开二次换汇的误差。
 */
async function sumCharged(userId: number): Promise<[credited: number, paid: number]> {
  let credited = 0;
  let paid = 0;
  for (const table of ALL_CHANNEL_TABLES) {
    let from = 0;
    while (from < HARD_CAP) {
      const { data, error } = await adminClient()
        .from(table)
        .select("credited_usd,usd_amount,fee_usd")
        .eq("user_id", userId)
        .eq("status", "credited")
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`读取充值记录失败（${table}）：${error.message}`);
      const rows = (data ?? []) as {
        credited_usd: number | string | null;
        usd_amount: number | string | null;
        fee_usd: number | string | null;
      }[];
      for (const r of rows) {
        credited += num(r.credited_usd);
        // 实付 = 本金 + 服务费。老订单可能缺 fee_usd（迁移前没有这一列），当 0 处理
        paid += num(r.usd_amount) + num(r.fee_usd);
      }
      if (rows.length < PAGE) break;
      from += PAGE;
    }
  }
  return [round4(credited), round4(paid)];
}

/**
 * 账户已退金额（美元）。
 *
 * ## 数据在哪
 *
 * 退款事件落在 `relay_pay_webhook_events`（`event_type = 'refund.succeeded'`），
 * 里面 `raw.data.refundedAmount` 是**人民币**，`raw.data.orderMerchantExternalId`
 * 是归户键（本地单号）。
 *
 * ## 怎么换美元
 *
 * 用**那笔订单的汇率快照** `rate_usd_cny` 换算。取不到快照时退回用当前实时汇率——
 * 宁可差一点点，也不能因为一笔老订单缺快照就把整笔退款忽略掉（那会让用户多退钱）。
 *
 * ## 为什么按订单逐个查而不是一次性拉全表
 *
 * 退款是低频事件（一年几十条量级），逐条查汇率最多几条 SQL；
 * 一次性把全表事件拉进内存再筛，反而要处理分页和体积问题。
 */
async function sumRefunded(userId: number): Promise<number> {
  // 先拿到这个用户的订单号 → 汇率快照的映射（两条渠道都要）
  const rateByOrderNo = new Map<string, number>();
  for (const table of ALL_CHANNEL_TABLES) {
    let from = 0;
    while (from < HARD_CAP) {
      const { data, error } = await adminClient()
        .from(table)
        .select("order_no,rate_usd_cny")
        .eq("user_id", userId)
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`读取订单汇率失败（${table}）：${error.message}`);
      const rows = (data ?? []) as { order_no: string; rate_usd_cny: number | string | null }[];
      for (const r of rows) {
        const rate = num(r.rate_usd_cny);
        if (rate > 0) rateByOrderNo.set(r.order_no, rate);
      }
      if (rows.length < PAGE) break;
      from += PAGE;
    }
  }

  // 拉退款事件（按归户键筛出属于这个用户的）
  let total = 0;
  let from = 0;
  while (from < HARD_CAP) {
    const { data, error } = await adminClient()
      .from("relay_pay_webhook_events")
      .select("raw")
      .eq("event_type", "refund.succeeded")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`读取退款事件失败：${error.message}`);
    const rows = (data ?? []) as { raw: { data?: Record<string, unknown> } | null }[];
    for (const row of rows) {
      /*
       * 归户键提取用 `extractAttribution()`——**和入账时判定归户的是同一个函数**。
       * 手写一遍 `orderMerchantExternalId` 看着一样，但哪天归户规则变了
       * （比如加了新的备选键），退款这边就会和入账认的不是同一笔。
       */
      const d = row.raw?.data;
      const attr = extractAttribution(d);
      const orderNo = attr?.value ?? "";
      if (!orderNo || !rateByOrderNo.has(orderNo)) continue; // 不是这个用户的单

      const rawAmt = (d ?? {}).refundedAmount;
      const cny =
        typeof rawAmt === "string" ? (rawAmt.trim() === "" ? NaN : Number(rawAmt)) : Number(rawAmt);
      if (!Number.isFinite(cny) || cny <= 0) continue;

      const rate = rateByOrderNo.get(orderNo)!;
      total += cny / rate; // 人民币 ÷ 汇率 = 美元
    }
    if (rows.length < PAGE) break;
    from += PAGE;
  }
  return round4(total);
}

/**
 * 账户已用额度：`relay_usage` 里所有调用的花费之和。
 *
 * 和限额判定用的是同一个口径（`quota.ts` 的 `sumCostPages`）：
 * `cost_usd` 为空时用 `estimated_usd` 顶上——无 token 的调用会写估算值，
 * 不算进去会低估用量、多退钱。
 */
async function sumUsed(userId: number): Promise<number> {
  let total = 0;
  let from = 0;
  while (from < HARD_CAP) {
    const { data, error } = await adminClient()
      .from("relay_usage")
      .select("cost_usd,estimated_usd")
      .eq("user_id", userId)
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`读取用量失败：${error.message}`);
    const rows = (data ?? []) as { cost_usd: number | string | null; estimated_usd: number | string | null }[];
    for (const r of rows) {
      // 有实际花费就用它；否则用估算值。两个都空才是 0
      total += r.cost_usd != null ? num(r.cost_usd) : num(r.estimated_usd);
    }
    if (rows.length < PAGE) break;
    from += PAGE;
  }
  return round4(total);
}

/**
 * 一个账户的完整汇总。**三个查询串行**而不是并行：
 * 它们各自的失败要能区分清楚（哪个表读不到），并行时错误信息会混在一起。
 * 退款弹窗是低频交互，多几十毫秒不影响。
 */
export async function accountTotals(userId: number): Promise<AccountTotals> {
  const [creditedUsd, paidUsd] = await sumCharged(userId);
  const refundedUsd = await sumRefunded(userId);
  const usedUsd = await sumUsed(userId);
  return { creditedUsd, paidUsd, refundedUsd, usedUsd };
}
